import type { Readable } from "node:stream";

export const protocol = 1;
export const wallMs = 1800;
export const cpuMs = 350;
export const frameLimit = 1600 * 1024;
export const payloadLimit = 32 * 1024;
export const brokerLimit = 12;

export function frame(value: unknown, limit = frameLimit): string {
  const json = JSON.stringify(value);
  if (!json || Buffer.byteLength(json) > limit) throw new Error("Add-on payload exceeds byte limit");
  return json + "\n";
}

export async function* frames(stream: Readable, limit = frameLimit): AsyncGenerator<unknown> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end === -1 ? undefined : end);
      if (rest.length + part.length > limit) throw new Error("Add-on frame exceeds byte limit");
      rest = rest.length ? Buffer.concat([rest, part]) : part;
      if (end === -1) break;
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(rest);
      rest = Buffer.alloc(0);
      yield JSON.parse(decoded) as unknown;
      start = end + 1;
    }
  }
  if (rest.length) throw new Error("Incomplete add-on frame");
}

export function jsonValue(input: unknown, depth = 0, budget = { nodes: 4096 }): boolean {
  if (--budget.nodes < 0 || depth > 16) return false;
  if (input === null || typeof input === "boolean" || typeof input === "string") return true;
  if (typeof input === "number") return Number.isFinite(input);
  if (Array.isArray(input)) return input.every((item) => jsonValue(item, depth + 1, budget));
  if (typeof input !== "object") return false;
  return Object.entries(input).every(([key, value]) => !["__proto__", "constructor", "prototype"].includes(key) &&
    jsonValue(value, depth + 1, budget));
}

export function toolResult(input: unknown): input is { ok: boolean; code?: string; [key: string]: unknown } {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return false;
  const value = input as Record<string, unknown>;
  return typeof value.ok === "boolean" &&
    (value.code === undefined || (typeof value.code === "string" && value.code.length <= 128)) && jsonValue(value);
}
