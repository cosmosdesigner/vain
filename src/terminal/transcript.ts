import type { DailyMode, RunEvent, TurnDiagnostics, WorkPlan, WorkSummary } from "../sdk/index.js";
import { checkLabel } from "../core/work-verification.js";
import { printable } from "./editor.js";
import { posix, win32 } from "node:path";

export type FilePreview = { path: string; startLine: number; endLine: number; totalLines: number; truncated: boolean };
type Completion = Extract<NonNullable<RunEvent["data"]>, { status: string }>;
export type Row = {
  id: string; kind: "you" | "vain" | "tool" | "mark"; text: string; route?: string;
  callId?: string; turnId?: string; historical?: boolean;
  tool?: string; target?: string; result?: string; resultCode?: string; ref?: string; log?: string; elapsed?: number;
  phase?: "queued" | "approval" | "approved" | "running" | "unknown" | "ok" | "failed";
  argumentsRaw?: string; operationTarget?: string; runningSince?: number; resultLabel?: string;
  filePreview?: FilePreview;
  completion?: Completion;
  pausedWork?: WorkSummary;
  mode?: DailyMode;
  plan?: WorkPlan;
  diagnostics?: TurnDiagnostics;
  steering?: boolean;
};
const beginsTurn = (row: Row) => row.kind === "you" && !row.steering;
const namePrefix = 48;
/**
 * Infer a short display name for a session from the conversation itself.
 * A name is only meaningful once the user has sent enough messages to reveal a
 * topic: the first `nameAfterMessages` user turns. Returns undefined before then.
 */
export function inferSessionName(rows: readonly Row[], nameAfterMessages = 3): string | undefined {
  const turns = rows.filter((row) => row.kind === "you");
  if (turns.length < nameAfterMessages) return undefined;
  // Summarize the topic from the most recent user turn, collapsing whitespace
  // and capping length to a single readable label.
  return short(turns[turns.length - 1].text).slice(0, namePrefix).trim() || undefined;
}
export function filePreviewTitle({ path, startLine, endLine, totalLines, truncated }: FilePreview) {
  const range = totalLines ? `lines ${startLine}–${endLine} of ${totalLines}${truncated ? " (partial)" : ""}` : "empty file";
  return `Local file · ${path} · ${range}`;
}
export const nextFilePage = ({ path, endLine, truncated }: FilePreview) =>
  truncated ? `More: Show ${JSON.stringify(path)} from line ${endLine + 1}` : "";
const json = (text: string): Record<string, unknown> => {
  try { return JSON.parse(text) ?? {}; } catch { return {}; }
};
const short = (text: string) => printable(text).replace(/\s+/g, " ").slice(0, 250);
export const workLabel = (work: WorkSummary) => ({
  unchanged: "No recorded changes", changed_verified: "Changed and verified", changed_unverified: "Changed, not verified",
  blocked_or_interrupted: "Blocked or interrupted",
})[work.state];
export function workLines(work: WorkSummary) {
  return [
    workLabel(work),
    `Recorded edits: ${work.files.length} · verification: ${work.verification.replaceAll("_", " ")}`,
    ...work.checks.flatMap(({ check, status, code }) => [
      `Required check: ${short(checkLabel(check))} · ${status.replaceAll("_", " ")}${code ? ` (${short(code)})` : ""}`,
      `  Scope: ${check.paths.map(short).join(", ")}`,
    ]),
    ...(work.unknownEffects ? ["Some effects are unknown."] : []),
    ...(work.untrackedCommands ? ["Other command exits do not establish coverage; their effects were not tracked."] : []),
    ...(work.nextStep ? [`Next: ${short(work.nextStep)}`] : []),
  ];
}
function cwdLabel(path: string) {
  const flavor = /^[a-z]:|^\\\\/iu.test(path) ? win32 : posix;
  return flavor.basename(path) || flavor.parse(path).root || ".";
}
function target(t: Record<string, unknown>) {
  return t.command ? `${JSON.stringify(t.command)} ${Array.isArray(t.args) ? t.args.map((x) => JSON.stringify(x)).join(" ") : ""} @ ${typeof t.cwd === "string" ? cwdLabel(t.cwd) : "."}`
    : [t.path, t.query, t.pattern].find((item): item is string => typeof item === "string") ?? "";
}
function operationTarget(tool: string | undefined, t: Record<string, unknown>) {
  if (tool === "run" && typeof t.command === "string") {
    const word = (value: unknown) => typeof value === "string" && /^[\w./:@-]+$/u.test(value) ? value : JSON.stringify(value);
    const cwd = typeof t.cwd === "string" && t.cwd !== "." ? ` @ ${cwdLabel(t.cwd)}` : "";
    return short([word(t.command), ...(Array.isArray(t.args) ? t.args.map(word) : [])].join(" ") + cwd);
  }
  if (tool === "search") return short(`${typeof t.path === "string" ? t.path : "."}${typeof t.query === "string" ? `: ${JSON.stringify(t.query)}` : ""}`);
  if (tool === "read" && typeof t.path === "string" && Number.isSafeInteger(t.startLine)) {
    return short(`${t.path}:${t.startLine}${Number.isSafeInteger(t.endLine) ? `–${t.endLine}` : ""}`);
  }
  return short(target(t));
}
function resultLabel(result: Record<string, unknown>, tool?: string) {
  if (typeof result.exitCode === "number") return `exit ${result.exitCode}`;
  if (!result.ok) return typeof result.code === "string" ? result.code.replaceAll("_", " ") : "failed";
  const diff = result.diff as { before?: unknown; after?: unknown } | undefined;
  if (result.changed && (tool === "patch" || tool === "write") && typeof diff?.before === "string" && typeof diff?.after === "string") {
    const lines = (text: string) => text ? text.replace(/\r?\n$/, "").split("\n").length : 0;
    return `+${lines(diff.after)} −${lines(diff.before)}`;
  }
  return result.changed ? "changed" : "ok";
}

export class Transcript {
  rows: Row[] = [];
  private context?: TurnDiagnostics["context"];
  private tools = new Map<string, Row>();
  private delta?: Row;
  private beginsWithDelta?: boolean;
  get leadingDeltaId() { return this.beginsWithDelta ? this.rows[0]?.id : undefined; }
  private toolId(event: RunEvent) { return `${event.turnId}:${event.callId}`; }
  private tool(event: RunEvent) {
    const key = this.toolId(event);
    let row = this.tools.get(key);
    if (!row) {
      row = { id: key, kind: "tool", text: "pending", phase: "queued", callId: event.callId, turnId: event.turnId };
      this.tools.set(key, row);
      this.rows.push(row);
    }
    return row;
  }
  append(event: RunEvent, observedAt?: number) {
    const { data, id, type } = event;
    if (event.diagnostics?.context) this.context = event.diagnostics.context;
    if (!data) return;
    this.beginsWithDelta ??= type === "delta";
    if (type !== "delta" && type !== "tool-output") this.delta = undefined;
    if (type === "start" && "instruction" in data) this.rows.push({
      id, kind: "you", text: data.instruction, route: data.route, turnId: event.turnId, mode: data.mode, plan: data.plan,
    });
    if (type === "steering" && "message" in data) this.rows.push({ id, kind: "you", steering: true, text: `Steer: ${data.message}`, turnId: event.turnId });
    if (type === "delta" && "delta" in data) {
      if (!this.delta) {
        this.delta = { id, kind: "vain", text: "", turnId: event.turnId };
        this.rows.push(this.delta);
      }
      this.delta.text += data.delta;
    }
    if (type === "tool-call" && "argumentsRaw" in data) {
      const args = json(data.argumentsRaw);
      Object.assign(this.tool(event), {
        tool: data.toolName, target: target(args), argumentsRaw: data.argumentsRaw, operationTarget: operationTarget(data.toolName, args),
      });
    }
    if (type === "approval" && event.callId && "decision" in data) {
      const row = this.tool(event);
      if (data.decision === "pending") Object.assign(row, { phase: "approval", text: "awaiting approval" });
      if (data.decision === "allow") Object.assign(row, { phase: "approved", text: "approved" });
      if (data.decision === "deny") Object.assign(row, { phase: "failed", text: "denied", resultLabel: "denied" });
    }
    if (type === "tool-intent" && "target" in data && "toolName" in data) {
      const row = this.tool(event);
      Object.assign(row, {
        tool: data.toolName, target: target(data.target), text: observedAt === undefined ? "outcome unknown" : "running",
        phase: observedAt === undefined ? "unknown" : "running", runningSince: observedAt,
        operationTarget: data.toolName !== "run" && row.operationTarget ? row.operationTarget : operationTarget(data.toolName, data.target),
      });
    }
    if (type === "tool-output" && "channel" in data) {
      const row = this.tool(event);
      row.log = ((row.log ?? "") + data.text).slice(-8192);
      row.phase = observedAt === undefined ? "unknown" : "running";
      row.text = observedAt === undefined ? "outcome unknown" : `running · ${short(row.log).slice(-120)}`;
    }
    if (type === "recovery" && event.callId && "resolution" in data && data.resolution === "outcome_unknown") {
      const row = this.tool(event);
      Object.assign(row, { tool: row.tool ?? "run", phase: "unknown", text: "outcome unknown", runningSince: undefined,
        target: row.target || target(data.target), operationTarget: row.operationTarget || operationTarget("run", data.target) });
    }
    if (type === "tool-result" && "result" in data) {
      const r = json(data.result);
      const row = this.tool(event);
      const tool = row.tool ?? (r.command ? "run" : r.diff ? "patch" : "tool");
      Object.assign(row, { result: data.result, resultCode: typeof r.code === "string" ? r.code : undefined,
        ref: data.outputRef?.id, target: target(data.target ?? r) || row.target,
        tool, phase: r.ok ? "ok" : "failed", runningSince: undefined, resultLabel: resultLabel(r, tool),
        operationTarget: row.operationTarget || operationTarget(tool, data.target ?? r),
        text: r.ok ? r.changed ? "changed" : "ok" : typeof r.code === "string" ? r.code : "failed",
        elapsed: data.elapsedMs });
      if (typeof r.exitCode === "number") row.text += ` · exit ${r.exitCode}`;
    }
    if (type === "error" && "message" in data) this.rows.push({ id, kind: "mark", text: data.message });
    if (type === "execution-checkpoint" && "pauseReason" in data) this.rows.push({
      id, kind: "mark", turnId: event.turnId, pausedWork: data.work, text: `${workLabel(data.work)} · ${data.pauseReason}`,
    });
    if (type === "complete" && "status" in data) this.rows.push({
      id, kind: "mark", turnId: event.turnId, completion: data, diagnostics: event.diagnostics,
      text: `${data.status} · ${data.reason}${data.work ? ` · ${workLabel(data.work)}` : ""}`,
    });
  }
  get lastTurnId() { return this.rows.findLast(row => row.turnId)?.turnId; }
  changes() {
    return this.rows.filter(row => (row.tool === "patch" || row.tool === "write") && row.text === "changed").toReversed();
  }
  firstFailedCheck(turnId = this.lastTurnId) {
    if (!turnId) return;
    const end = this.rows.findLast(row => row.turnId === turnId && (row.completion || row.pausedWork));
    const required = (end?.completion?.work ?? end?.pausedWork)?.checks.find(check => check.status === "failed");
    const rows = this.rows.filter(row => row.turnId === turnId && row.phase === "failed");
    return {
      required,
      row: required ? rows.find(row => row.callId === required.callId) :
        rows.find(row => row.tool === "run" && typeof json(row.result ?? "").exitCode === "number"),
    };
  }
  contextReport(): string {
    const snapshot = this.context;
    if (!snapshot) return "No model request estimate recorded in the loaded conversation.";
    const { total, budget, reserve, tools, instructions, history, retainedPairs, checkpointResults, duplicateGroups, usage } = snapshot;
    return [
      `Estimated input: ${total} (byte-based, not provider tokens)`,
      `Effective budget: ${budget} · response reserve: ${reserve} · input limit: ${budget - reserve}`,
      `Tools: ${tools} · system and user instructions: ${instructions}`,
      `History, results and framing: ${history}`,
      `Compaction checkpoint covers ${checkpointResults} result${checkpointResults === 1 ? "" : "s"}; ` +
        `${retainedPairs} pair${retainedPairs === 1 ? "" : "s"} sent.`,
      `Duplicate inspection groups omitted: ${duplicateGroups}`,
      usage ? `Provider-reported usage: ${usage.input} input / ${usage.output} output tokens`
        : "Provider-reported usage: unavailable for this request",
    ].join("\n");
  }
  /** Show the active operation even when later calls in the same batch are queued. */
  operations(turnId: string | undefined, limit: number, failedOnly = false) {
    if (!turnId || limit < 1) return [];
    const recent: Row[] = [];
    let active: Row | undefined;
    let queued: Row | undefined;
    for (let i = this.rows.length - 1; i >= 0; i--) {
      const row = this.rows[i];
      if (row.turnId !== turnId) continue;
      if (beginsTurn(row)) break;
      if (row.kind !== "tool") continue;
      if (failedOnly) { if (row.phase === "failed") return [row]; continue; }
      if (row.phase === "running" || row.phase === "approval" || row.phase === "approved" || row.phase === "unknown") active ??= row;
      else if (row.phase === "queued") queued = row;
      else if (recent.length < limit) recent.push(row);
    }
    active ??= queued;
    return active ? [...recent.slice(0, limit - 1).reverse(), active] : recent.reverse();
  }
  /** Compact glanceable count of tool operations in the most recent turn. */
  summary(): string {
    let start = this.rows.length;
    for (let i = this.rows.length - 1; i >= 0; i--) {
      if (beginsTurn(this.rows[i])) { start = i + 1; break; }
    }
    const ops = this.rows.slice(start).filter((row) => row.kind === "tool").length;
    return ops ? `${ops} operation${ops === 1 ? "" : "s"} this turn` : "";
  }

  latestTurn() {
    const end = this.rows.findLastIndex((row) => row.completion || beginsTurn(row));
    const row = this.rows[end];
    if (!row?.completion || !row.turnId) return;
    const files = new Set<string>();
    const commands: string[] = [];
    let failures = 0, exits = 0, partial = true;
    for (let i = end - 1; i >= 0; i--) {
      const operation = this.rows[i];
      if (operation.turnId !== row.turnId) continue;
      if (beginsTurn(operation)) { partial = false; break; }
      if (operation.kind !== "tool") continue;
      const result = json(operation.result ?? "");
      if ((operation.tool === "patch" || operation.tool === "write") && result.ok === true &&
          result.changed === true && typeof result.path === "string") files.add(result.path);
      if (operation.phase === "failed") failures++;
      if (operation.tool === "run" && typeof result.exitCode === "number") {
        exits++;
        commands.push(`${operation.operationTarget || "run"} · exit ${result.exitCode}`);
      } else if (operation.tool === "run" && operation.phase !== "queued") {
        commands.push(`${operation.operationTarget || "run"} · ${operation.resultLabel ?? operation.text} (no exit recorded)`);
      }
    }
    return { ...row.completion, ...(row.diagnostics && { diagnostics: row.diagnostics }),
       files: (row.completion.work?.files ?? [...files].reverse()).map(short),
       commands: commands.reverse(), failures, exits, partial };
  }

  pausedWork() {
    return this.rows.findLast((row) => row.pausedWork || row.completion || beginsTurn(row))?.pausedWork;
  }

  /** Browsing can merge older pages without changing the view's transcript or scroll anchors. */
  historySnapshot() {
    const snapshot = new Transcript();
    snapshot.beginsWithDelta = this.beginsWithDelta;
    snapshot.rows = this.rows.map((row) => ({ ...row }));
    for (const row of snapshot.rows) if (row.kind === "tool") snapshot.tools.set(row.id, row);
    return snapshot;
  }

  prepend(events: readonly RunEvent[]) {
    const older = new Transcript();
    for (const event of events) older.append(event);
    this.context ??= older.context;
    if (older.beginsWithDelta === undefined) return;
    const first = this.rows[0], last = older.rows.at(-1);
    if (this.beginsWithDelta && first?.kind === "vain" && last?.kind === "vain" &&
        older.delta === last && last.turnId === first.turnId) {
      // Pages can split one response. Keep its loaded ID as the scroll anchor.
      first.text = last.text + first.text;
      older.rows.pop();
    }
    this.beginsWithDelta = older.beginsWithDelta;
    for (const row of older.rows) if (row.kind === "vain") row.historical = true;
    // A page boundary can separate a call from its result. Enrich the existing
    // row rather than adding a second visible operation or moving its anchor.
    for (const [id, row] of older.tools) {
      const newer = this.tools.get(id);
      if (newer) {
        newer.target ||= row.target;
        newer.argumentsRaw ??= row.argumentsRaw;
        newer.operationTarget ||= row.operationTarget;
        if (row.tool && (!newer.tool || newer.tool === "tool")) newer.tool = row.tool;
      } else this.tools.set(id, row);
    }
    this.rows = [...older.rows.filter((row) => row.kind !== "tool" || this.tools.get(row.id) === row), ...this.rows];
  }
}

export function rowTitle(row: Row) {
  if (row.filePreview) return filePreviewTitle(row.filePreview);
  if (row.completion && row.diagnostics) return `${row.text}\n${diagnosticLines(row.diagnostics, row.completion)[1]}`;
  if (row.kind === "tool" && row.tool === "run") {
    const outcome = short(row.resultLabel ?? row.text);
    const code = row.resultCode && row.resultCode !== row.resultLabel ? ` · ${short(row.resultCode)}` : "";
    return `run · ${outcome}${code}${row.elapsed === undefined ? "" : ` · ${row.elapsed} ms`}${row.target ? ` · ${short(row.target)}` : ""}`;
  }
  return row.kind === "tool" ? `${short(row.tool ?? "tool")} ${short(row.target ?? "")} · ${short(row.text)}${row.elapsed === undefined ? "" : ` · ${row.elapsed} ms`}`
    : row.kind === "mark" ? row.text : `${row.text}${row.route ? `\n${row.route}` : ""}`;
}

export function diagnosticLines(d: TurnDiagnostics, { rounds, calls }: Pick<Completion, "rounds" | "calls">) {
  const seconds = (ms: number) => `${(ms / 1000).toFixed(2)}s`;
  return [
    `Elapsed ${seconds(d.durationMs)} · active ${seconds(d.activeMs)}`,
    `Model ${seconds(d.inferenceMs)} · tools ${seconds(d.toolMs)} · approval ${seconds(d.approvalMs)}`,
    `Tool calls ${calls} of ${d.callLimit} · model rounds ${rounds} of ${d.roundLimit}`,
    ...(d.lastOperation ? [`Last operation: ${d.lastOperation}`] : []),
    ...(d.firstOutputMs === undefined ? [] : [`First model output: ${seconds(d.firstOutputMs)}`]),
    `Repeated inspections: ${d.repeatedInspections} · compacted: ${d.compactions}`,
    `Recorded failures: ${d.failures} · recovered: ${d.recoveries}`,
    ...(d.usage ? [`Tokens: ${d.usage.input} in · ${d.usage.output} out (${d.usage.reportedRounds} reported rounds)`] : []),
  ];
}

export function rowDetail(row: Row, full?: string) {
  if (row.filePreview) return [filePreviewTitle(row.filePreview), row.text, nextFilePage(row.filePreview)].filter(Boolean).join("\n");
  if (row.pausedWork) return [row.text, ...workLines(row.pausedWork)].join("\n");
  if (row.completion) return [row.text,
    ...(row.completion.work ? workLines(row.completion.work) : []),
    ...(row.diagnostics ? diagnosticLines(row.diagnostics, row.completion) : []),
  ].join("\n");
  const result = full ?? row.result;
  const value = json(result ?? "");
  const header = rowTitle(row);
  if (row.kind !== "tool") return [header, ...(row.mode ? [`Mode: ${row.mode}`] : []), ...(row.plan ? [
    `Objective: ${row.plan.objective}`, ...row.plan.constraints.map(item => `Constraint: ${item}`),
    ...row.plan.checks.map(check => `Expected check: ${checkLabel(check)} · ${check.paths.join(", ")}`),
  ] : [])].join("\n");
  const raw = row.argumentsRaw;
  const args = raw ? `\nArguments:\n${raw.slice(0, 4096)}${raw.length > 4096 ? "\n[arguments truncated]" : ""}` : "";
  const diff = value.diff as { before?: string; after?: string; startLine?: number } | undefined;
  if ((row.tool === "patch" || row.tool === "write") && diff && typeof diff.before === "string" && typeof diff.after === "string") {
    const snippet = (text: string, marker: string) => text ? text.replace(/\r?\n$/u, "").split(/\r?\n/u).map(x => `${marker} ${x}`) : [];
    return [header, `@@ line ${typeof diff.startLine === "number" ? diff.startLine : "?"} @@`,
      ...snippet(diff.before, "−"), ...snippet(diff.after, "+")].join("\n") + args;
  }
  if (row.tool === "run" && (typeof value.stdout === "string" || typeof value.stderr === "string")) {
    const string = (field: unknown, fallback = "") => typeof field === "string" ? field : fallback;
    const process = `${string(value.signal) ? `\nsignal: ${string(value.signal)}` : ""}${string(value.message) ? `\n${string(value.message)}` : ""}`;
    return `${header}\ncwd: ${string(value.cwd, ".")} · mode: ${string(value.mode, "unknown")}${process}\nstdout:\n${string(value.stdout)}\nstderr:\n${string(value.stderr)}` +
      `${Object.values((value.truncated ?? {}) as object).some(Boolean) ? "\n[command output truncated by host]" : ""}${args}`;
  }
  const formatted = result ? Object.keys(value).length ? JSON.stringify(value, null, 2) : result : "";
  const log = row.log && row.resultCode === "outcome_unknown" ? `\nRecorded output before interruption:\n${row.log}` : "";
  return `${header}\n${result ? formatted + log : row.log ?? ""}${args}`;
}
