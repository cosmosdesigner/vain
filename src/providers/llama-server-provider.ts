import type { InternalRequest, StreamEvent } from "./internal-types.js";
import { fetchProvider, isContextOverflow, providerHttpError } from "../core/provider-retry.js";
import { chatHistory } from "./chat-history.js";
import { streamLines } from "./stream-lines.js";

type FetchLike = typeof fetch;

const tool = (request: InternalRequest) =>
  request.tools?.map((item) => ({
    type: "function",
    function: { name: item.name, description: item.description, parameters: item.inputSchema },
  }));

export class LlamaServerProvider {
  readonly id = "llama-server";
  readonly baseUrl: URL;
  readonly model?: string;
  
  constructor(options: { baseUrl?: string; model?: string } = {}, private readonly transport: FetchLike = fetch) {
    this.baseUrl = new URL(options.baseUrl ?? "http://127.0.0.1:9931");
    this.model = options.model;
  }

  async discover(fetcher: FetchLike = this.transport): Promise<{ id: string; name: string; runtime: "llama-server"; template: string; supportsTools: boolean; supportsStreaming: boolean }[]> {
    const response = await fetcher(new URL("/v1/models", this.baseUrl), { redirect: "error" });
    if (!response.ok) throw new Error(`llama-server unavailable (${response.status})`);
    const body = (await response.json()) as { data?: Array<{ id: string; name?: string }> };
    if (!Array.isArray(body?.data) || body.data.some((model) => typeof model?.id !== "string" || !model.id.trim())) {
      throw new Error("llama-server returned an invalid model catalogue");
    }
    return body.data.map(({ id, name }) => ({
      id, name: typeof name === "string" ? name : id, runtime: "llama-server" as const, template: "configured",
      supportsTools: true, supportsStreaming: true,
    }));
  }

  async *stream(request: InternalRequest, signal?: AbortSignal, fetcher: FetchLike = this.transport,
    onActivity?: () => void): AsyncIterable<StreamEvent> {
    signal?.throwIfAborted();
    const model = request.model || this.model;
    if (!model?.trim()) throw new Error("Select a served llama-server model first");
    const messages = chatHistory(request.messages, "llama");
    if (request.systemPrompt && !messages.some(({ role }) => role === "system")) {
      messages.unshift({ role: "system", content: request.systemPrompt });
    }
    const response = await fetchProvider(fetcher, new URL("/v1/chat/completions", this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal, redirect: "error",
      body: JSON.stringify({ model, messages, tools: tool(request), stream: true }),
    });
    if (!response.ok) throw await providerHttpError(response, "llama-server");
    if (!response.body) throw new Error("llama-server returned no stream");
    onActivity?.();
    const calls = new Map<number, { name: string; argumentsRaw: string; callId?: string }>();
    let finished = false;
    let usage: { input: number; output: number } | undefined;
    for await (const line of streamLines(response.body)) {
      signal?.throwIfAborted();
      if (!line.startsWith("data:")) continue;
      const value = line.slice(5).trim();
      if (value === "[DONE]") {
        if ([...calls.values()].some((call) => !call.name.trim() || !call.argumentsRaw.trim())) {
          yield { type: "error", message: "Incomplete llama-server tool call", code: "incomplete" };
          return;
        }
        for (const [index, call] of [...calls].sort(([a], [b]) => a - b)) yield { type: "tool-call", ...call, index };
        yield { type: "complete", ...(usage && { usage }) };
        return;
      }
      const item = JSON.parse(value);
      if (item.usage) usage = { input: item.usage.prompt_tokens, output: item.usage.completion_tokens };
      const choice = item.choices?.[0];
      if (item.error || (finished && choice) || (choice?.finish_reason && !["stop", "tool_calls"].includes(choice.finish_reason))) {
        yield { type: "error", message: "llama-server did not finish normally",
          code: !calls.size && isContextOverflow(item.error?.code ?? item.error?.type) ? "context_length_exceeded" : "incomplete" };
        return;
      }
      const delta = choice?.delta;
      if (delta?.content || delta?.reasoning_content || delta?.reasoning || delta?.tool_calls?.length ||
          choice?.finish_reason || item.usage) onActivity?.();
      if ((delta?.content != null && typeof delta.content !== "string") ||
          (delta?.tool_calls != null && !Array.isArray(delta.tool_calls))) {
        yield { type: "error", message: "Invalid llama-server delta", code: "invalid_stream" };
        return;
      }
      if (delta?.content) yield { type: "delta", content: delta.content };
      for (const [position, call] of (delta?.tool_calls ?? []).entries()) {
        const index = call?.index ?? position;
        const current = calls.get(index) ?? { name: "", argumentsRaw: "", callId: undefined };
        if (!call || !Number.isSafeInteger(index) || index < 0 || index >= 256 ||
            (call.id != null && (typeof call.id !== "string" || !call.id || call.id.length > 256 ||
              (current.callId !== undefined && call.id !== current.callId))) ||
            (call.function?.name != null && typeof call.function.name !== "string") ||
            (call.function?.arguments != null && typeof call.function.arguments !== "string")) {
          yield { type: "error", message: "Invalid llama-server tool fragment", code: "invalid_stream" };
          return;
        }
        current.callId = call.id ?? current.callId;
        current.name += call.function?.name ?? "";
        current.argumentsRaw += call.function?.arguments ?? "";
        calls.set(index, current);
        if (calls.size > 256 || current.name.length > 256 || current.argumentsRaw.length > 64 * 1024) {
          yield { type: "error", message: "llama-server tool-call stream limit reached", code: "tool_call_limit" };
          return;
        }
      }
      if (choice?.finish_reason === "tool_calls" && !calls.size) {
        yield { type: "error", message: "Missing llama-server tool calls", code: "incomplete" };
        return;
      }
      if (choice?.finish_reason) finished = true;
    }
    yield { type: "error", message: "truncated llama-server stream", code: "truncated" };
  }
}
