import type { InternalRequest, StreamEvent } from "./internal-types.js";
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
    const response = await fetcher(new URL("/v1/models", this.baseUrl));
    if (!response.ok) throw new Error(`llama-server unavailable (${response.status})`);
    const body = (await response.json()) as { data?: Array<{ id: string; name?: string }> };
    return (body.data ?? []).map(({ id }) => ({
      id, name: id, runtime: "llama-server" as const, template: "configured",
      supportsTools: true, supportsStreaming: true,
    }));
  }

  async *stream(request: InternalRequest, signal?: AbortSignal, fetcher: FetchLike = this.transport): AsyncIterable<StreamEvent> {
    const response = await fetcher(new URL("/v1/chat/completions", this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal, redirect: "error",
      body: JSON.stringify({ model: request.model ?? this.model, messages: chatHistory(request.messages, "llama"), tools: tool(request), stream: true }),
    });
    if (!response.ok) throw new Error(`llama-server request failed (${response.status})`);
    if (!response.body) throw new Error("llama-server returned no stream");
    const calls = new Map<number, { name: string; argumentsRaw: string; callId?: string }>();
    for await (const line of streamLines(response.body)) {
      if (!line.startsWith("data:")) continue;
      const value = line.slice(5).trim();
      if (value === "[DONE]") {
        for (const [index, call] of [...calls].sort(([a], [b]) => a - b)) yield { type: "tool-call", ...call, index };
        yield { type: "complete" };
        return;
      }
      const item = JSON.parse(value) as any;
      const choice = item.choices?.[0];
      if (item.error || (choice?.finish_reason && !["stop", "tool_calls"].includes(choice.finish_reason))) {
        yield { type: "error", message: "llama-server did not finish normally", code: "incomplete" };
        return;
      }
      const delta = choice?.delta;
      if (delta?.content) yield { type: "delta", content: delta.content };
      for (const [position, call] of (delta?.tool_calls ?? []).entries()) {
        const index = call.index ?? position;
        const current = calls.get(index) ?? { name: "", argumentsRaw: "", callId: undefined };
        current.callId = call.id ?? current.callId;
        current.name += call.function?.name ?? "";
        current.argumentsRaw += call.function?.arguments ?? "";
        calls.set(index, current);
        if (calls.size > 256 || current.name.length > 256 || current.argumentsRaw.length > 64 * 1024) {
          yield { type: "error", message: "llama-server tool-call stream limit reached", code: "tool_call_limit" };
          return;
        }
      }
    }
    yield { type: "error", message: "truncated llama-server stream", code: "truncated" };
  }
}
