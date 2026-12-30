import type { InternalRequest, StreamEvent } from "./internal-types.js";
import { fetchProvider, isContextOverflow, providerHttpError } from "../core/provider-retry.js";
import { chatHistory } from "./chat-history.js";
import { streamLines } from "./stream-lines.js";

type FetchLike = typeof fetch;
type OllamaTag = { name?: unknown; digest?: unknown; size?: unknown; remote_model?: unknown; remote_host?: unknown };

const tool = (request: InternalRequest) =>
  request.tools?.map((item) => ({
    type: "function",
    function: { name: item.name, description: item.description, parameters: item.inputSchema },
  }));

export class OllamaProvider {
  readonly id = "ollama-native";
  readonly baseUrl: URL;
  readonly model?: string;
  
  constructor(options: { baseUrl?: string; model?: string; contextTokens?: number; think?: boolean | string; onLoadMs?: (ms: number) => void } = {}, private readonly transport: FetchLike = fetch) {
    this.baseUrl = new URL(options.baseUrl ?? "http://127.0.0.1:11434");
    this.model = options.model;
    this.contextTokens = options.contextTokens;
    this.think = options.think ?? undefined;
    this.onLoadMs = options.onLoadMs;
  }
  private readonly contextTokens?: number;
  private readonly think?: boolean | string;
  private readonly onLoadMs?: (ms: number) => void;
  
  async discover(fetcher: FetchLike = this.transport) {
    const response = await fetcher(new URL("/api/tags", this.baseUrl), { redirect: "error" });
    if (!response.ok) throw new Error(`Ollama unavailable (${response.status})`);
    const body = (await response.json()) as { models?: OllamaTag[] };
    return (body.models ?? []).flatMap(({ name, digest, size, remote_model, remote_host }) =>
      typeof name !== "string" ? [] : [{
        id: name, name, digest: typeof digest === "string" ? digest : undefined,
        runtime: "ollama" as const, template: "native", supportsTools: true, supportsStreaming: true,
        // Tag presence alone includes cloud aliases and does not establish a local artifact.
        localArtifact: typeof size === "number" && Number.isSafeInteger(size) && size > 0 &&
          !remote_model && !remote_host && /^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,127}$/.test(name) &&
          name.split("/").length <= 3 && !/(?:^|[-:/.])cloud(?:$|[-:/.])/i.test(name) &&
          typeof digest === "string" && /^(?:sha256:)?[a-f0-9]{64}$/i.test(digest),
      }]);
  }

  async *stream(request: InternalRequest, signal?: AbortSignal, fetcher: FetchLike = this.transport,
    onActivity?: () => void): AsyncIterable<StreamEvent> {
    const response = await fetchProvider(fetcher, new URL("/api/chat", this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal, redirect: "error",
      body: JSON.stringify({ model: request.model ?? this.model, messages: chatHistory(request.messages, "ollama"), tools: tool(request), stream: true,
        ...(this.think !== undefined ? { think: this.think } : {}),
        ...(this.contextTokens ? { options: { num_ctx: this.contextTokens } } : {}) }),
    });
    if (!response.ok) {
      const failure = await providerHttpError(response, "Ollama");
      if (failure.contextExceeded) throw failure;
      if (response.status === 400 || response.status === 422) {
        yield { type: "error", code: "ollama_request_rejected",
          message: `Ollama rejected the coding request (HTTP ${response.status}). This model may not support tools.` };
      } else {
        throw failure;
      }
      return;
    }
    if (!response.body) throw new Error("Ollama returned no stream");
    onActivity?.();
    for await (const line of streamLines(response.body)) {
      if (!line.trim()) continue;
      const item = JSON.parse(line) as any;
      if (item.message?.thinking || item.message?.content || item.message?.tool_calls?.length || item.done) onActivity?.();
      if (item.error || item.done_reason === "length") {
        yield { type: "error", message: item.done_reason === "length" ? "Ollama output limit reached" : "Ollama stream failed",
          code: isContextOverflow(item.error?.code ?? item.error?.type) ? "context_length_exceeded" : "incomplete" };
        return;
      }
      if (item.message?.content) yield { type: "delta", content: item.message.content };
      for (const call of item.message?.tool_calls ?? []) {
        const args: unknown = call.function?.arguments;
        yield { type: "tool-call", name: call.function?.name ?? "",
          argumentsRaw: typeof args === "string" ? args : JSON.stringify(args) ?? "" };
      }
      if (item.done) {
        if (typeof item.load_duration === "number") this.onLoadMs?.(item.load_duration / 1e6);
        yield { type: "complete", usage: { input: item.prompt_eval_count, output: item.eval_count } };
        return;
      }
    }
    yield { type: "error", message: "truncated Ollama stream", code: "truncated" };
  }
}
