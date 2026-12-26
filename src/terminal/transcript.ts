import type { RunEvent } from "../sdk/index.js";
import { printable } from "./editor.js";

export type Row = {
  id: string; kind: "you" | "vain" | "tool" | "mark"; text: string; route?: string;
  callId?: string; turnId?: string; historical?: boolean;
  tool?: string; target?: string; result?: string; resultCode?: string; ref?: string; log?: string; elapsed?: number;
};
const json = (text: string): Record<string, unknown> => {
  try { return JSON.parse(text) ?? {}; } catch { return {}; }
};
const short = (text: string) => printable(text).replace(/\s+/g, " ").slice(0, 250);
function target(t: Record<string, unknown>) {
  return t.command ? `${JSON.stringify(t.command)} ${Array.isArray(t.args) ? t.args.map((x) => JSON.stringify(x)).join(" ") : ""} @ ${typeof t.cwd === "string" ? t.cwd.split("/").filter(Boolean).at(-1) ?? "/" : "."}`
    : [t.path, t.query, t.pattern].find((item): item is string => typeof item === "string") ?? "";
}

export class Transcript {
  rows: Row[] = [];
  private tools = new Map<string, Row>();
  private delta?: Row;
  private beginsWithDelta?: boolean;
  get leadingDeltaId() { return this.beginsWithDelta ? this.rows[0]?.id : undefined; }
  private toolId(event: RunEvent) { return `${event.turnId}:${event.callId}`; }
  private tool(event: RunEvent) {
    const key = this.toolId(event);
    let row = this.tools.get(key);
    if (!row) {
      row = { id: key, kind: "tool", text: "pending", callId: event.callId, turnId: event.turnId };
      this.tools.set(key, row);
      this.rows.push(row);
    }
    return row;
  }
  append(event: RunEvent) {
    const { data, id, type } = event;
    if (!data) return;
    this.beginsWithDelta ??= type === "delta";
    if (type !== "delta" && type !== "tool-output") this.delta = undefined;
    if (type === "start" && "instruction" in data) this.rows.push({ id, kind: "you", text: data.instruction, route: data.route });
    if (type === "delta" && "delta" in data) {
      if (!this.delta) {
        this.delta = { id, kind: "vain", text: "", turnId: event.turnId };
        this.rows.push(this.delta);
      }
      this.delta.text += data.delta;
    }
    if (type === "tool-call" && "argumentsRaw" in data) Object.assign(this.tool(event), {
      tool: data.toolName, target: target(json(data.argumentsRaw)),
    });
    if (type === "tool-intent" && "target" in data && "toolName" in data) Object.assign(this.tool(event), {
      tool: data.toolName, target: target(data.target), text: "running",
    });
    if (type === "tool-output" && "channel" in data) {
      const row = this.tool(event);
      row.log = ((row.log ?? "") + data.text).slice(-8192);
      row.text = `running · ${short(row.log).slice(-120)}`;
    }
    if (type === "tool-result" && "result" in data) {
      const r = json(data.result);
      const row = this.tool(event);
      Object.assign(row, { result: data.result, resultCode: typeof r.code === "string" ? r.code : undefined,
        ref: data.outputRef?.id, target: target(data.target ?? r) || row.target,
        tool: row.tool ?? (r.command ? "run" : r.diff ? "patch" : "tool"),
        text: r.ok ? r.changed ? "changed" : "ok" : typeof r.code === "string" ? r.code : "failed",
        elapsed: data.elapsedMs });
      if (typeof r.exitCode === "number") row.text += ` · exit ${r.exitCode}`;
    }
    if (type === "error" && "message" in data) this.rows.push({ id, kind: "mark", text: data.message });
    if (type === "complete" && "status" in data) this.rows.push({ id, kind: "mark", text: `${data.status} · ${data.reason}` });
  }
  /** Compact glanceable count of tool operations in the most recent turn. */
  summary(): string {
    let start = this.rows.length;
    for (let i = this.rows.length - 1; i >= 0; i--) {
      if (this.rows[i].kind === "you") { start = i + 1; break; }
    }
    const ops = this.rows.slice(start).filter((row) => row.kind === "tool").length;
    return ops ? `${ops} operation${ops === 1 ? "" : "s"} this turn` : "";
  }

  prepend(events: readonly RunEvent[]) {
    const older = new Transcript();
    for (const event of events) older.append(event);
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
        if (newer.tool === "tool") newer.tool = row.tool;
      } else this.tools.set(id, row);
    }
    this.rows = [...older.rows.filter((row) => row.kind !== "tool" || this.tools.get(row.id) === row), ...this.rows];
  }
}

export function rowTitle(row: Row) {
  return row.kind === "tool" ? `${short(row.tool ?? "tool")} ${short(row.target ?? "")} · ${short(row.text)}${row.elapsed === undefined ? "" : ` · ${row.elapsed} ms`}`
    : row.kind === "mark" ? row.text : `${row.text}${row.route ? `\n${row.route}` : ""}`;
}

export function rowDetail(row: Row, full?: string) {
  const result = full ?? row.result;
  const value = json(result ?? "");
  const header = rowTitle(row);
  if (row.kind !== "tool") return header;
  const diff = value.diff as { before?: string; after?: string; startLine?: number } | undefined;
  if ((row.tool === "patch" || row.tool === "write") && diff && typeof diff.before === "string" && typeof diff.after === "string") {
    return `${header}\n@@ line ${typeof diff.startLine === "number" ? diff.startLine : "?"} @@\n${diff.before.split("\n").map((x) => `− ${x}`).join("\n")}\n${diff.after.split("\n").map((x) => `+ ${x}`).join("\n")}`;
  }
  if (row.tool === "run" && (typeof value.stdout === "string" || typeof value.stderr === "string")) {
    const string = (field: unknown, fallback = "") => typeof field === "string" ? field : fallback;
    const process = `${string(value.signal) ? `\nsignal: ${string(value.signal)}` : ""}${string(value.message) ? `\n${string(value.message)}` : ""}`;
    return `${header}\ncwd: ${string(value.cwd, ".")} · mode: ${string(value.mode, "unknown")}${process}\nstdout:\n${string(value.stdout)}\nstderr:\n${string(value.stderr)}` +
      `${Object.values((value.truncated ?? {}) as object).some(Boolean) ? "\n[command output truncated by host]" : ""}`;
  }
  const formatted = result ? Object.keys(value).length ? JSON.stringify(value, null, 2) : result : "";
  const log = row.log && row.resultCode === "outcome_unknown" ? `\nRecorded output before interruption:\n${row.log}` : "";
  return `${header}\n${result ? formatted + log : row.log ?? ""}`;
}
