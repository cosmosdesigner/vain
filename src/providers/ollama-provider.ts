import type { InternalRequest, StreamEvent } from "./internal-types.js";
import { chatHistory } from "./chat-history.js";
import { streamLines } from "./stream-lines.js";

type FetchLike = typeof fetch;

const tool = (request: InternalRequest) =>
  request.tools?.map((item) => ({
    type: "function",
    function: { name: item.name, description: item.description, parameters: item.inputSchema },
  }));

export class OllamaProvider {
  readonly id = "ollama-native";
  readonly baseUrl: URL;
  readonly model?: string;
  
  constructor(options: { baseUrl?: string; model?: string; contextTokens?: number; onLoadMs?: (ms: number) => void } = {}, private readonly transport: FetchLike = fetch) {
    this.baseUrl = new URL(options.baseUrl ?? "http://127.0.0.1:11434");
    this.model = options.model;
    this.contextTokens = options.contextTokens;
    this.onLoadMs = options.onLoadMs;
  }
  private readonly contextTokens?: number;
  private readonly onLoadMs?: (ms: number) => void;
  
  async discover(fetcher: FetchLike = this.transport): Promise<{ id: string; name: string; runtime: "ollama"; template: string; supportsTools: boolean; supportsStreaming: boolean; digest?: string }[]> {
    const response = await fetcher(new URL("/api/tags", this.baseUrl));
    if (!response.ok) throw new Error(`Ollama unavailable (${response.status})`);
    const body = (await response.json()) as { models?: Array<{ name: string; digest?: string }> };
    return (body.models ?? []).map(({ name, digest }) => ({
      id: name, name, digest, runtime: "ollama" as const, template: "native",
      supportsTools: true, supportsStreaming: true,
    }));
  }

  async *stream(request: InternalRequest, signal?: AbortSignal, fetcher: FetchLike = this.transport): AsyncIterable<StreamEvent> {
    const response = await fetcher(new URL("/api/chat", this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal, redirect: "error",
      body: JSON.stringify({ model: request.model ?? this.model, messages: chatHistory(request.messages, "ollama"), tools: tool(request), stream: true,
        ...(this.contextTokens ? { options: { num_ctx: this.contextTokens } } : {}) }),
    });
    if (!response.ok) throw new Error(`Ollama request failed (${response.status})`);
    if (!response.body) throw new Error("Ollama returned no stream");
    for await (const line of streamLines(response.body)) {
      if (!line.trim()) continue;
      const item = JSON.parse(line) as any;
      if (item.error || item.done_reason === "length") {
        yield { type: "error", message: item.done_reason === "length" ? "Ollama output limit reached" : "Ollama stream failed", code: "incomplete" };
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
