import type { Row } from "./transcript.js";
import { glyph } from "./theme.js";

/** Keep the state before the target, so truncation never hides it behind a path or arguments. */
export function operationLine(row: Row, now: number) {
  const tool = row.tool ?? "tool";
  const target = row.operationTarget ? ` · ${row.operationTarget}` : "";
  switch (row.phase) {
    case "approval": return `? ${tool} · awaiting approval${target}`;
    case "unknown": return `? ${tool} · outcome unknown${target}`;
    case "approved": return `${glyph.queued} ${tool} · approved${target}`;
    case "running": {
      const seconds = row.runningSince === undefined ? "" : ` ${(Math.max(0, now - row.runningSince) / 1000).toFixed(1)} s`;
      return `${glyph.working} ${tool} · running${seconds}${target}`;
    }
    case "ok": return `${glyph.success} ${tool} · ${row.resultLabel ?? "ok"}${target}`;
    case "failed": return `${glyph.error} ${tool} · ${row.resultLabel ?? "failed"}${target}`;
    default: return `${glyph.queued} ${tool} · queued${target}`;
  }
}
