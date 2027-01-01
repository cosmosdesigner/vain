import { createHash } from "node:crypto";
import type { ToolResult } from "./execution-turn.js";
import { commandKey, confirmedChange, isFileEdit, observedExit, pathKey } from "./tool-effects.js";

const historyLimit = 512;
const inspectionWindow = 12;
const inspectionRepeatLimit = 5;

export function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
  }
  return value;
}

const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function remember<T>(history: Map<string, T>, key: string, value: T) {
  history.delete(key);
  history.set(key, value);
  if (history.size > historyLimit) history.delete(history.keys().next().value!);
}

/** Turn-local evidence only. No raw arguments, outputs or paths are retained. */
export class ProgressTracker {
  constructor(private readonly headless = false) {}
  private readonly observations = new Map<string, true>();
  private readonly failures = new Map<string, number>();
  private readonly editedPaths = new Map<string, number>();
  private readonly recentInspections: boolean[] = [];
  private workspaceRevision = 0;
  private novel = false;
  private novelCommand = false;
  private repeatedInspection = false;
  private evaluated = false;
  freshRead = false;
  repeatedRootListing = false;

  get mixedInspectionLoop() {
    return this.recentInspections.length === inspectionWindow &&
      this.recentInspections.filter(Boolean).length >= inspectionRepeatLimit;
  }

  beginRound() {
    this.novel = this.novelCommand = this.repeatedInspection = this.evaluated = this.freshRead = false;
  }

  endRound(previous: number) {
    return this.novel || (this.novelCommand && !this.repeatedInspection) ? 0 : previous + Number(this.evaluated);
  }

  recovered() { this.novel = true; }

  clearInspectionWindow() {
    this.recentInspections.length = 0;
    this.repeatedRootListing = false;
  }

  private observe(value: unknown, commandOnly = false) {
    const key = fingerprint(value);
    const repeated = this.observations.has(key);
    remember(this.observations, key, true);
    if (commandOnly) this.novelCommand ||= !repeated;
    else this.novel ||= !repeated;
    this.evaluated = true;
    return repeated;
  }

  record(tool: string, argumentsRaw: string, result: ToolResult, target: Record<string, unknown>,
    verification?: unknown) {
    let repeatedInspection = false;
    let failureCount = 0;
    if (this.headless) {
      if (result.ok) this.observe([tool, stable(result)]);
      else this.evaluated = true;
    } else if (confirmedChange(tool, result)) {
      remember(this.editedPaths, fingerprint(pathKey(result.path)), ++this.workspaceRevision);
      this.recovered();
      this.clearInspectionWindow();
    } else if (tool === "run" && observedExit(result)) {
      const identity = Object.keys(target).length ? commandKey(target) : argumentsRaw;
      const repeated = this.observe(["run", identity, this.workspaceRevision, result.exitCode, verification], !verification);
      if (!repeated && verification) this.clearInspectionWindow();
    } else if (result.ok && (tool === "read" || tool === "search")) {
      if (tool === "read") {
        const path = typeof result.path === "string" ? pathKey(result.path) : result.path;
        const revision = this.editedPaths.get(fingerprint(path ?? null));
        repeatedInspection = this.observe([tool, path, result.startLine, result.endLine,
          result.hash ?? stable(result), revision]);
        this.freshRead ||= !repeatedInspection;
      } else {
        // The same evidence is not made novel by a different query, path alias
        // or traversal order. Keep the actual returned entries significant.
        const output = Array.isArray(result.entries)
          ? [result.entries.map(entry => JSON.stringify(stable(entry))).sort(), result.truncated]
          : stable(result);
        repeatedInspection = this.observe([tool, output]);
        if (repeatedInspection && Array.isArray(result.entries)) {
          // Successful built-in searches have already passed input validation.
          const args = JSON.parse(argumentsRaw);
          this.repeatedRootListing ||= args?.query === undefined && typeof (args?.path ?? ".") === "string" &&
            pathKey(args?.path ?? ".") === "";
        }
      }
      this.repeatedInspection ||= repeatedInspection;
      this.recentInspections.push(repeatedInspection);
      if (this.recentInspections.length > inspectionWindow) this.recentInspections.shift();
    } else if (isFileEdit(tool) || tool === "run" || !result.ok) {
      this.evaluated = true;
    }

    if (!result.ok) {
      let input: unknown = argumentsRaw;
      try { input = stable(JSON.parse(argumentsRaw)); } catch { /* malformed input */ }
      // An observed failing check after a correction is a new verification,
      // unlike a repeated policy denial or an invalid invocation.
      const state = !this.headless && tool === "run" && observedExit(result) ? [this.workspaceRevision, verification] : null;
      const key = fingerprint([tool, input, result.code, state]);
      failureCount = (this.failures.get(key) ?? 0) + 1;
      remember(this.failures, key, failureCount);
    }
    return { repeatedInspection, failureCount };
  }
}
