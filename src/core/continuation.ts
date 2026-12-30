import type { RunEvent } from "../sdk/index.js";
import { isInspection, parseToolResult, uncertainEffect } from "./tool-effects.js";

export function continuationObjective(events: readonly RunEvent[], parent: string): string {
  const starts = new Map(events.flatMap(({ type, turnId, data }) =>
    type === "start" && turnId && data && "instruction" in data ? [[turnId, data] as const] : []));
  const seen = new Set<string>();
  while (!seen.has(parent)) {
    seen.add(parent);
    const start = starts.get(parent);
    if (!start) break;
    if (!start.continuedFrom) return start.instruction;
    parent = start.continuedFrom;
  }
  throw new Error("Cannot identify the original objective of this partial turn.");
}

export function continuationEvidence(events: readonly RunEvent[], parent?: string): RunEvent[] {
  if (!parent) return [];
  const starts = new Map(events.flatMap(({ type, turnId, data }) =>
    type === "start" && turnId && data && "instruction" in data ? [[turnId, data] as const] : []));
  const lineage = new Set<string>();
  while (parent && !lineage.has(parent)) {
    lineage.add(parent);
    parent = starts.get(parent)?.continuedFrom;
  }
  return events.filter(({ turnId }) => turnId && lineage.has(turnId));
}

/** Continuation never reconciles or authorizes operations from the parent turn. */
export function continuationParent(events: readonly RunEvent[]): string {
  const end = events.at(-1);
  const data = end?.data;
  if (end?.type !== "complete" || !end.turnId || !data || !("status" in data) ||
      !(data.status === "cancelled" || (data.status === "blocked" &&
        (data.reason.endsWith("_budget") ||
          ["provider_idle_timeout", "stagnant_inspection", "empty_response", "required_check_incomplete"].includes(data.reason))))) {
    throw new Error("No eligible partial turn to continue. Use /resume for an active turn.");
  }
  if (data.work?.unknownEffects) throw new Error("Cannot continue a turn with an unconfirmed tool outcome. Inspect the affected paths or command effects first.");
  const results = new Map<string, ReturnType<typeof parseToolResult>>();
  const intents = new Map<string, string>();
  for (const event of continuationEvidence(events, end.turnId)) {
    if (!event.callId) continue;
    const key = JSON.stringify([event.turnId, event.callId]);
    if (event.type === "tool-intent" && event.data && "toolName" in event.data &&
        !isInspection(event.data.toolName)) intents.set(key, event.data.toolName);
    if (event.type === "tool-result" && event.data && "result" in event.data) {
      results.set(key, parseToolResult(event.data.result));
    }
  }
  for (const [id, name] of intents) {
    if (uncertainEffect(name, results.get(id))) {
      throw new Error("Cannot continue a turn with an unconfirmed tool outcome.");
    }
  }
  return end.turnId;
}
