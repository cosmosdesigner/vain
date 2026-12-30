import type { DailyMode, RunEvent } from "../sdk/index.js";

export function isDailyMode(value: unknown): value is DailyMode {
  return value === "ask" || value === "plan" || value === "code" || value === "review";
}

export function storedDailyBinding(events: readonly RunEvent[], turnId: string) {
  const start = events.find(event => event.type === "start" && event.turnId === turnId)?.data;
  if (!start || !("instruction" in start)) throw new Error("Missing stored turn mode binding.");
  const mode = start.mode === undefined ? "code" : start.mode; // Pre-mode journal.
  if (!isDailyMode(mode) || (start.modeLocalOnly !== undefined && (start.modeLocalOnly !== true || mode !== "ask"))) {
    throw new Error("Invalid stored turn mode binding.");
  }
  return { mode, modeLocalOnly: start.modeLocalOnly };
}

export function withDailyMode(event: RunEvent, mode: DailyMode, modeLocalOnly?: true): RunEvent {
  return event.type === "start" && event.data && "instruction" in event.data
    ? { ...event, data: { ...event.data, mode, ...(modeLocalOnly && { modeLocalOnly }) } } : event;
}
