import { rowTitle, type Row } from "./transcript.js";

export function activityLabel(row: Row) {
  const kind = row.kind === "you" ? row.steering ? "Guidance" : "Prompt"
    : row.kind === "vain" ? row.filePreview ? "Local preview" : "Answer"
    : row.kind === "tool" ? "Tool" : row.completion ? "Outcome" : row.pausedWork ? "Checkpoint" : "Notice";
  return `${kind} · ${rowTitle(row).replace(/\s+/g, " ").trim().slice(0, 180)}`;
}

/** Project recorded evidence to counts. Never interpolate a journal value, even an enum or error code. */
export function sanitizedReport(rows: readonly Row[], hasOlder: boolean) {
  let completed = 0, blocked = 0, failed = 0, cancelled = 0, other = 0, checkpoints = 0;
  let okTools = 0, failedTools = 0, unknownTools = 0, pendingTools = 0;
  let verifiedChanges = 0, unverifiedChanges = 0;
  for (const row of rows) {
    if (row.completion) {
      switch (row.completion.status) {
        case "completed": completed++; break;
        case "blocked": blocked++; break;
        case "failed": failed++; break;
        case "cancelled": cancelled++; break;
        default: other++;
      }
      const work = row.completion.work;
      if (work?.state === "changed_verified") verifiedChanges++;
      if (work?.state === "changed_unverified") unverifiedChanges++;
    }
    if (row.pausedWork) checkpoints++;
    if (row.kind === "tool") {
      if (row.phase === "unknown" || row.resultCode === "outcome_unknown") unknownTools++;
      else if (row.phase === "ok") okTools++;
      else if (row.phase === "failed") failedTools++;
      else pendingTools++;
    }
  }
  return [
    hasOlder ? "Scope: loaded transcript only; older records omitted." : "Scope: loaded transcript only.",
    ...(completed + blocked + failed + cancelled + other + checkpoints + okTools + failedTools + unknownTools + pendingTools === 0
      ? ["No turn outcomes, pause checkpoints or tool activity recorded."] : []),
    `Turn outcomes: ${completed} completed, ${blocked} blocked, ${failed} failed, ${cancelled} cancelled, ${other} other.`,
    `Pause checkpoints: ${checkpoints}.`,
    `Tools: ${okTools} ok, ${failedTools} failed or denied, ${unknownTools} unknown, ${pendingTools} pending.`,
    `Recorded changed turns: ${verifiedChanges} verified, ${unverifiedChanges} unverified.`,
    "Counts reflect recorded evidence, not independent verification.",
  ].join("\n");
}
