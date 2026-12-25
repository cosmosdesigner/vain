import { readFile } from "node:fs/promises";
import type { InternalRequest, StreamEvent } from "./internal-types.js";

export interface StreamProvider {
  stream(request: InternalRequest, signal?: AbortSignal): AsyncIterable<StreamEvent>;
}

export interface DiagnosticResult {
  outcome: "passed" | "no-tool-call" | "failed";
  content: string;
  toolName?: string;
}

/** Performs the same two-turn read-tool round trip for every provider. */
export async function readRoundTrip(provider: StreamProvider, fixturePath: string): Promise<DiagnosticResult> {
  const tool = {
    name: "read", description: "Read a UTF-8 fixture file",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  };
  const first: InternalRequest = {
    model: "fixture-model",
    messages: [{ role: "user", content: "Read src/account.ts and report the unique marker." }],
    tools: [tool],
  };
  const events: StreamEvent[] = [];
  for await (const event of provider.stream(first)) events.push(event);
  const call = events.find((event): event is Extract<StreamEvent, { type: "tool-call" }> => event.type === "tool-call");
  if (!call) return { outcome: "no-tool-call", content: events.filter((event) => event.type === "delta").map((event) => event.content).join("") };

  const args = JSON.parse(call.argumentsRaw || "{}") as { path?: string };
  if (args.path && !args.path.endsWith("src/account.ts")) {
    return { outcome: "failed", content: "tool path denied" };
  }
  const content = await readFile(fixturePath, "utf8");
  const toolCallId = call.callId ?? crypto.randomUUID();
  const second: InternalRequest = {
    model: "fixture-model",
    messages: [
      ...first.messages,
      { role: "assistant", content: call.argumentsRaw, toolName: call.name, toolCallId },
      { role: "tool", content, toolName: call.name, toolCallId },
    ],
    tools: [tool],
  };
  const final: string[] = [];
  for await (const event of provider.stream(second)) if (event.type === "delta") final.push(event.content);
  const answer = final.join("");
  return { outcome: answer.includes("displayName") ? "passed" : "failed", content: answer, toolName: call.name };
}
