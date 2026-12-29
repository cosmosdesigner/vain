import type { RunEvent } from "../sdk/index.js";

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
  if (end?.type !== "complete" || !end.turnId || !end.data || !("reason" in end.data) ||
      end.data.status !== "blocked" ||
      !(end.data.reason.endsWith("_budget") ||
        ["provider_idle_timeout", "stagnant_inspection", "empty_response", "required_check_incomplete"].includes(end.data.reason))) {
    throw new Error("No eligible partial turn to continue. Use /resume for an active turn.");
  }
  if (end.data.work?.unknownEffects) throw new Error("Cannot continue a turn with an unconfirmed tool outcome. Inspect the affected paths or command effects first.");
  const results = new Map<string, string>();
  const intents = new Map<string, string>();
  for (const event of events) {
    if (event.turnId !== end.turnId || !event.callId) continue;
    if (event.type === "tool-intent" && event.data && "toolName" in event.data &&
        !["read", "search"].includes(event.data.toolName)) intents.set(event.callId, event.data.toolName);
    if (event.type === "tool-result" && event.data && "result" in event.data) {
      results.set(event.callId, event.data.result);
    }
  }
  for (const [id, name] of intents) {
    const raw = results.get(id);
    if (!raw) throw new Error("Cannot continue a turn with an unconfirmed tool outcome.");
    const result = JSON.parse(raw);
    const write = name === "patch" || name === "write";
    const confirmed = result?.ok === true && (!write || result.verified === true);
    const knownFailure = result?.ok === false && (result.code === "denied" ||
      (name === "run" && result.code === "nonzero_exit" && Number.isInteger(result.exitCode)) ||
      (write && ["stale_file", "patch_not_applied"].includes(result.code)));
    if (!confirmed && !knownFailure) {
      throw new Error("Cannot continue a turn with an unconfirmed tool outcome.");
    }
  }
  return end.turnId;
}
