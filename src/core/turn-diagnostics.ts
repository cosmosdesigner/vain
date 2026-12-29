import type { TurnDiagnostics } from "../sdk/index.js";

type Phase = TurnDiagnostics["phase"];

export function turnDiagnostics(previous: TurnDiagnostics | undefined, roundLimit: number, callLimit: number) {
  const started = performance.now();
  let since = started;
  const durations = {
    host: 0, approval: previous?.approvalMs ?? 0, inference: previous?.inferenceMs ?? 0, tool: previous?.toolMs ?? 0,
  };
  const counters = {
    firstOutputMs: previous?.firstOutputMs,
    repeatedInspections: previous?.repeatedInspections ?? 0,
    stagnantRounds: previous?.stagnantRounds ?? 0,
    failures: previous?.failures ?? 0,
    recoveries: previous?.recoveries ?? 0,
    compactions: previous?.compactions ?? 0,
    lastOperation: previous?.lastOperation,
    pendingStop: previous?.pendingStop,
    rejectedContextTokens: previous?.rejectedContextTokens,
    rootListingRecoveryAttempted: previous?.rootListingRecoveryAttempted,
    usage: previous?.usage ? { ...previous.usage } : undefined,
    context: previous?.context,
  };
  let phase: Phase = "host";
  return {
    counters,
    get phase() { return phase; },
    transition(next: Phase) {
      const now = performance.now();
      durations[phase] += now - since;
      since = now;
      phase = next;
      if (next !== "host") counters.lastOperation = next;
    },
    snapshot(): TurnDiagnostics {
      const now = performance.now();
      const elapsed = (key: Phase) => durations[key] + (phase === key ? now - since : 0);
      return {
        ...counters, phase, roundLimit, callLimit,
        durationMs: Math.round((previous?.durationMs ?? 0) + now - started),
        activeMs: Math.ceil((previous?.activeMs ?? 0) + now - started - (elapsed("approval") - (previous?.approvalMs ?? 0))),
        approvalMs: Math.round(elapsed("approval")),
        inferenceMs: Math.round(elapsed("inference")),
        toolMs: Math.round(elapsed("tool")),
        usage: counters.usage && { ...counters.usage },
      };
    },
  };
}
