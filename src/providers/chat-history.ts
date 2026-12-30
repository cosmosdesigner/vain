import type { InternalRequest } from "./internal-types.js";

type Message = {
  role: string;
  content: string;
  tool_calls?: unknown[];
  tool_call_id?: string;
  tool_name?: string;
};

/** Reconstitute assistant tool-call batches from the portable ordered history. */
export function chatHistory(messages: InternalRequest["messages"], format: "ollama" | "llama" | "splash" | "openrouter"): Message[] {
  const history: Message[] = [];
  for (const message of messages) {
    if (message.role === "assistant" && message.toolCallId && message.toolName) {
      let previous = history.at(-1);
      if (previous?.role !== "assistant") {
        previous = { role: "assistant", content: "" };
        history.push(previous);
      }
      const name = message.toolName;
      let args: unknown = {};
      if (format === "ollama") {
        // Ollama requires an object in history, including when a call was rejected.
        try {
          const parsed = JSON.parse(message.content);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
        } catch { /* the actual validation error follows as a tool message */ }
      }
      (previous.tool_calls ??= []).push(format === "ollama"
        ? { function: { name, arguments: args } }
        : { id: message.toolCallId, type: "function", function: { name, arguments: message.content } });
    } else if (message.role === "tool") {
      history.push({ role: "tool", content: message.content, ...(format === "ollama"
        ? { tool_name: message.toolName } : { tool_call_id: message.toolCallId }) });
    } else {
      history.push({ role: message.role, content: message.content });
    }
  }
  return history;
}
