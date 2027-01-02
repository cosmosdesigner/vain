import { randomUUID } from "node:crypto";
import { createPrivateFileSync, privateSessionFile } from "./private-state.js";
import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { validatePolicyDecisionRequest, validateRunEvent, type DailyMode, type RunEvent, type SessionStore } from "../sdk/index.js";
import { confirmedChange, isFileEdit, isInspection, parseToolResult, uncertainEffect } from "../core/tool-effects.js";
import { isDailyMode } from "./daily-mode.js";

const migrations = [`
  CREATE TABLE sessions (
    workspace TEXT NOT NULL, profile TEXT NOT NULL, id TEXT NOT NULL,
    PRIMARY KEY (workspace, profile, id)
  ) STRICT;
  CREATE TABLE turns (
    seq INTEGER PRIMARY KEY, workspace TEXT NOT NULL, profile TEXT NOT NULL,
    session_id TEXT NOT NULL, id TEXT NOT NULL,
    UNIQUE (workspace, profile, session_id, id),
    FOREIGN KEY (workspace, profile, session_id) REFERENCES sessions
  ) STRICT;
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY, turn_seq INTEGER NOT NULL REFERENCES turns,
    id TEXT NOT NULL UNIQUE, type TEXT NOT NULL, body TEXT NOT NULL
  ) STRICT;
  CREATE INDEX events_turn ON events (turn_seq, seq);
`, `
  CREATE TABLE writers (
    workspace TEXT NOT NULL, profile TEXT NOT NULL, session_id TEXT NOT NULL,
    owner TEXT NOT NULL, pid INTEGER NOT NULL,
    PRIMARY KEY (workspace, profile, session_id),
    FOREIGN KEY (workspace, profile, session_id) REFERENCES sessions
  ) STRICT;
  CREATE TABLE outputs (
    event_id TEXT PRIMARY KEY REFERENCES events(id), content TEXT NOT NULL
  ) STRICT;
`, `
  ALTER TABLE sessions ADD COLUMN mode TEXT;
  ALTER TABLE sessions ADD COLUMN permission_tier INTEGER;
  ALTER TABLE sessions ADD COLUMN pin TEXT;
`];

export class SessionBusyError extends Error {
  constructor() { super("Session already has an active writer"); this.name = "SessionBusyError"; }
}

function isAlive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error; // Never steal on EPERM or an inconclusive probe.
  }
}

type OutputRef = { id: string; bytes: number };
const inlineOutputBytes = 4096;

/** Separate large tool payloads atomically without putting full logs on the history path. */
function separate(event: RunEvent): { event: RunEvent; content?: string } {
  const data = event.data;
  if (!data) return { event };
  if (event.type === "tool-output" && "text" in data && Buffer.byteLength(data.text) > inlineOutputBytes) {
    const outputRef: OutputRef = { id: event.id, bytes: Buffer.byteLength(data.text) };
    return { event: { ...event, data: { ...data, text: data.text.slice(0, 512), outputRef } }, content: data.text };
  }
  if (event.type === "tool-result" && "result" in data && Buffer.byteLength(data.result) > inlineOutputBytes) {
    let result: Record<string, unknown> = {};
    try { result = JSON.parse(data.result) ?? {}; } catch { /* an opaque legacy result */ }
    const preview = Object.fromEntries(Object.entries(result).flatMap<[string, unknown]>(([key, value]) => {
      if (key === "diff" && value && typeof value === "object") {
        const { startLine, offset } = value as Record<string, unknown>;
        return [[key, { startLine, offset, abridged: true }]];
      }
      if (value === null || typeof value === "number" || typeof value === "boolean") return [[key, value]];
      if (typeof value === "string") return [[key, value.length > 1024 ? `${value.slice(0, 1024)}…` : value]];
      if (key === "args" || key === "truncated") return [[key, value]];
      return [];
    }));
    const outputRef: OutputRef = { id: event.id, bytes: Buffer.byteLength(data.result) };
    return { event: { ...event, data: { ...data, result: JSON.stringify({ ...preview, abridged: true }), outputRef } }, content: data.result };
  }
  return { event };
}

function validId(id: unknown): id is string {
  return typeof id === "string" && !!id.trim() && !id.includes("\0") && id.length <= 256;
}

function invalidHistory(): never { throw new Error("Cannot fork malformed or unsupported session history"); }
function unknownEffect(): never { throw new Error("Cannot fork a checkpoint with an unconfirmed tool effect"); }
type Fields = Record<string, unknown>;

function fields(value: unknown, allowed?: string): Fields {
  const keys = allowed?.split(" ");
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      (keys && Object.keys(value).some(key => !keys.includes(key)))) invalidHistory();
  return value as Fields;
}

function parseHistoryJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return invalidHistory(); }
}

// These core payloads contain data, not journal links. Refuse unfamiliar structured
// references (including those hidden in a full result but not its stored preview).
// Strings such as file contents, arguments, and command output are verbatim text.
function checkOpaque(value: unknown) {
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (item && typeof item === "object") {
      for (const [key, child] of Object.entries(item)) {
        if (/^(ref|reference|through|continuedfrom)$|(?:session|turn|event|output|call|edit)(?:id|ids|ref|refs|reference|references)$/i
          .test(key.replace(/[_-]/g, ""))) invalidHistory();
        pending.push(child);
      }
    }
  }
}

type ForkCall = { id: string; tool: string; intent: boolean; result: boolean };
type ForkTurn = { id: string; calls: Map<string, ForkCall>; parent?: ForkTurn };
type ForkEvent = { id: string; turn: ForkTurn; edit: boolean };
type ForkRow = { id: string; type: string; body: string; content: string | null };

/** Re-key the known journal format, rejecting dangling links and unclassified effects. */
function copyTurn(rows: ForkRow[], source: { session: string; turn: string; workspace: string; profile: string },
  destination: string, turns: Map<string, ForkTurn>, events: Map<string, ForkEvent>) {
  if (rows[0]?.type !== "start" || rows.at(-1)?.type !== "complete") {
    throw new Error("Fork requires a completed turn checkpoint and a terminal history prefix");
  }
  const turn: ForkTurn = { id: randomUUID(), calls: new Map() };
  turns.set(source.turn, turn);
  const inLineage = (candidate: ForkTurn) => {
    for (let ancestor: ForkTurn | undefined = turn; ancestor; ancestor = ancestor.parent) {
      if (ancestor === candidate) return true;
    }
    return false;
  };
  const copyWork = (value: unknown) => {
    const work = fields(value, "state verification files checks unknownEffects untrackedCommands nextStep");
    if (!Array.isArray(work.checks)) invalidHistory();
    for (const check of work.checks) {
      const entry = fields(check, "check status callId code");
      fields(entry.check, "command args paths");
      if (entry.callId === undefined) continue;
      if (!validId(entry.callId)) invalidHistory();
      const matches: ForkCall[] = [];
      for (let ancestor: ForkTurn | undefined = turn; ancestor; ancestor = ancestor.parent) {
        const candidate = ancestor.calls.get(entry.callId);
        if (candidate) matches.push(candidate);
      }
      if (matches.length !== 1 || matches[0].tool !== "run" || !matches[0].result) invalidHistory();
      entry.callId = matches[0].id;
    }
    return work;
  };
  const copied = rows.map((row, index) => {
    const event = fields(parseHistoryJson(row.body), "id type sessionId turnId callId data diagnostics");
    if (!validateRunEvent(event) || !validId(row.id) || event.id !== row.id || event.type !== row.type ||
        event.sessionId !== source.session || event.turnId !== source.turn ||
        (row.type === "start" && index !== 0) || (row.type === "complete" && index !== rows.length - 1)) invalidHistory();
    const oldCall = event.callId;
    if (oldCall !== undefined && !validId(oldCall)) invalidHistory();
    let call = oldCall === undefined ? undefined : turn.calls.get(oldCall);
    if (row.type === "tool-call") {
      const data = fields(event.data, "toolName argumentsRaw index");
      if (oldCall === undefined || call || typeof data.toolName !== "string" || !data.toolName ||
          typeof data.argumentsRaw !== "string") invalidHistory();
      call = { id: randomUUID(), tool: data.toolName, intent: false, result: false };
      turn.calls.set(oldCall, call);
    } else if (oldCall !== undefined && !call) invalidHistory();
    if (call && !["tool-call", "approval", "tool-intent", "tool-output", "tool-result", "recovery"].includes(row.type)) invalidHistory();

    const id = randomUUID();
    let editResult = false;
    const content = row.content;
    const remapOutput = (data: Fields) => {
      if (data.outputRef === undefined && content === null) return;
      const ref = fields(data.outputRef, "id bytes");
      if (content === null || ref.id !== row.id || ref.bytes !== Buffer.byteLength(content)) invalidHistory();
      ref.id = id;
    };
    if (content !== null && row.type !== "tool-output" && row.type !== "tool-result") invalidHistory();
    switch (row.type) {
      case "start": {
        const data = fields(event.data, "instruction workspace profile provider model destination budget handoffFrom route continuedFrom plan mode modeLocalOnly");
        if (data.workspace !== source.workspace || data.profile !== source.profile ||
            typeof data.instruction !== "string" || typeof data.provider !== "string" || typeof data.model !== "string" ||
            (data.mode !== undefined && !isDailyMode(data.mode)) ||
            (data.modeLocalOnly !== undefined && (data.modeLocalOnly !== true || data.mode !== "ask"))) invalidHistory();
        if (data.continuedFrom !== undefined) {
          if (!validId(data.continuedFrom)) invalidHistory();
          const parent = turns.get(data.continuedFrom);
          if (!parent || parent === turn) invalidHistory();
          turn.parent = parent;
          data.continuedFrom = parent.id;
        }
        checkOpaque([data.plan, data.budget, data.handoffFrom]);
        break;
      }
      case "approval": {
        const data = fields(event.data, "decision request");
        const request = fields(data.request, "sessionId turnId callId target capabilityType pathPattern commandName reason");
        if (!validatePolicyDecisionRequest(request) || request.sessionId !== source.session ||
            request.turnId !== source.turn || request.callId !== oldCall || call?.intent || call?.result ||
            !["allow", "deny", "pending"].some(decision => decision === data.decision)) invalidHistory();
        checkOpaque(fields(request.target));
        // Historical record only: a terminal turn cannot be resumed, and later
        // turns authorize against their own journal, never this copied decision.
        request.sessionId = destination;
        request.turnId = turn.id;
        if (call) request.callId = call.id;
        break;
      }
      case "tool-intent": {
        const data = fields(event.data, "toolName target intent");
        if (!call || call.tool !== data.toolName || call.intent || call.result) invalidHistory();
        if (!isInspection(call.tool) && !isFileEdit(call.tool) && call.tool !== "run") unknownEffect();
        checkOpaque([fields(data.target), data.intent === undefined ? undefined : fields(data.intent)]);
        call.intent = true;
        break;
      }
      case "tool-output": {
        const data = fields(event.data, "channel text outputRef");
        if (!call?.intent || call.result || typeof data.text !== "string") invalidHistory();
        remapOutput(data);
        if (content !== null && data.text !== content.slice(0, 512)) invalidHistory();
        break;
      }
      case "tool-result": {
        const data = fields(event.data, "result target elapsedMs checkEvidence outputRef");
        if (!call || call.result || typeof data.result !== "string") invalidHistory();
        remapOutput(data);
        const result = parseToolResult(content ?? data.result);
        if (!result) invalidHistory();
        const preview = content === null ? undefined : parseToolResult(data.result);
        if (content !== null && (preview?.ok !== result.ok || preview.abridged !== true)) invalidHistory();
        checkOpaque([result, preview, data.target]);
        if (!call.intent && result.ok) invalidHistory();
        if (result.code === "outcome_unknown" || result.code === "patch_outcome_unknown" || result.code === "recovery_skip" ||
            (call.intent && uncertainEffect(call.tool, result))) unknownEffect();
        if (data.checkEvidence !== undefined) {
          const evidence = fields(data.checkEvidence, "stable inputs");
          if (call.tool !== "run" || !Array.isArray(evidence.inputs) || typeof evidence.stable !== "boolean") invalidHistory();
          for (const input of evidence.inputs) {
            const entry = fields(input, "path fingerprint editId");
            if (typeof entry.path !== "string" || typeof entry.fingerprint !== "string") invalidHistory();
            if (entry.editId === undefined) continue;
            if (!validId(entry.editId)) invalidHistory();
            const edit = events.get(entry.editId);
            if (!edit?.edit || !inLineage(edit.turn)) invalidHistory();
            entry.editId = edit.id;
          }
        }
        call.result = true;
        editResult = confirmedChange(call.tool, result);
        break;
      }
      case "compaction": {
        const data = fields(event.data, "through summary");
        if (!validId(data.through) || typeof data.summary !== "string") invalidHistory();
        const through = events.get(data.through);
        if (!through) invalidHistory();
        const summary = fields(parseHistoryJson(data.summary), "turns");
        const remapped = new Map<string, unknown>();
        for (const [key, facts] of Object.entries(fields(summary.turns))) {
          const referenced = turns.get(key);
          const entry = fields(facts, "replies edits checks failures");
          if (!referenced || !Array.isArray(entry.replies) || entry.replies.some(reply => typeof reply !== "string")) invalidHistory();
          for (const list of [entry.edits, entry.checks, entry.failures ?? []]) {
            if (!Array.isArray(list)) invalidHistory();
            for (const fact of list) fields(fact);
          }
          checkOpaque(entry);
          remapped.set(referenced.id, entry);
        }
        data.through = through.id;
        data.summary = JSON.stringify({ turns: Object.fromEntries(remapped) });
        break;
      }
      case "complete": {
        const data = fields(event.data, "status reason rounds calls work");
        if (!["completed", "blocked", "failed", "cancelled"].some(status => status === data.status) ||
            typeof data.reason !== "string" || !Number.isSafeInteger(data.rounds) || !Number.isSafeInteger(data.calls)) invalidHistory();
        if (["unconfirmed_tool_effects", "final_answer_with_unknown_effects"].includes(data.reason)) unknownEffect();
        if (data.work !== undefined && copyWork(data.work).unknownEffects === true) unknownEffect();
        break;
      }
      case "execution-checkpoint":
        if (event.data !== undefined) {
          const data = fields(event.data, "work pauseReason");
          if (typeof data.pauseReason !== "string") invalidHistory();
          if (copyWork(data.work).unknownEffects === true) unknownEffect();
        }
        break;
      case "recovery": unknownEffect(); // Acknowledgement/retry does not establish the original outcome.
      case "delta": fields(event.data, "delta"); break;
      case "model-round": fields(event.data, "round"); break;
      case "steering": fields(event.data, "message"); break;
      case "error": fields(event.data, "message code"); break;
      case "tool-call": break; // Already checked before resolving cross-event references.
      default: invalidHistory();
    }
    events.set(row.id, { id, turn, edit: editResult });
    return { id, type: row.type, body: JSON.stringify({ ...event, id, sessionId: destination, turnId: turn.id,
      ...(call && { callId: call.id }) }), content };
  });
  for (const call of turn.calls.values()) {
    if (call.intent && !call.result && !isInspection(call.tool)) unknownEffect();
  }
  return { id: turn.id, events: copied };
}

export interface SessionListing {
  sessionId: string;
  latestTurnId: string | null;
  resumable: boolean;
  model?: string;
  status?: string;
}

/** Per-session user choices; absent fields mean infer/default/Auto. */
export interface SessionSettings {
  mode?: DailyMode;
  permissionTier?: 0 | 1 | 2;
  pin?: string;
}

/** One connection is scoped to a canonical workspace and one trusted profile. */
export class SqliteSessionStore implements SessionStore {
  private readonly db: DatabaseSync;
  private readonly owner = randomUUID();
  private readonly held = new Set<string>();

  constructor(path: string, private readonly scope: { workspace: string; profile: "local" | "personal" | "work" }) {
    this.scope = { ...scope };
    try { createPrivateFileSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const info = lstatSync(path);
    if (!info.isFile() || info.nlink !== 1 || !privateSessionFile(path, info)) {
      throw new Error("Session database must be a private regular file (0600) in a trusted directory");
    }
    this.db = new DatabaseSync(path);
    try {
      this.db.exec("PRAGMA busy_timeout = 2500; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON");
      this.transaction(() => {
        const version = Number(this.db.prepare("PRAGMA user_version").get()?.user_version);
        if (!Number.isInteger(version) || version < 0 || version > migrations.length) {
          throw new Error(`Unsupported session database schema version ${version}`);
        }
        for (let i = version; i < migrations.length; i++) {
          this.db.exec(migrations[i]);
          this.db.exec(`PRAGMA user_version = ${i + 1}`);
        }
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private transaction<T>(write: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private get namespace() { return [this.scope.workspace, this.scope.profile] as const; }

  async withWriter<T>(id: string, create: boolean, action: () => Promise<T>): Promise<T> {
    if (!id || id.includes("\0") || id.length > 256) throw new Error("Invalid session ID");
    if (this.held.has(id)) throw new SessionBusyError();
    const key = [...this.namespace, id] as const;
    this.transaction(() => {
      if (create) this.db.prepare("INSERT OR IGNORE INTO sessions (workspace, profile, id) VALUES (?, ?, ?)").run(...key);
      if (!this.db.prepare("SELECT 1 FROM sessions WHERE workspace = ? AND profile = ? AND id = ?").get(...key)) {
        throw new Error("Session not found in this workspace and profile");
      }
      const row = this.db.prepare("SELECT pid FROM writers WHERE workspace = ? AND profile = ? AND session_id = ?").get(...key);
      if (row && isAlive(Number(row.pid))) throw new SessionBusyError();
      this.db.prepare("INSERT OR REPLACE INTO writers VALUES (?, ?, ?, ?, ?)").run(...key, this.owner, process.pid);
    });
    this.held.add(id);
    try { return await action(); }
    finally {
      try {
        this.db.prepare("DELETE FROM writers WHERE workspace = ? AND profile = ? AND session_id = ? AND owner = ?")
          .run(...key, this.owner);
      } finally { this.held.delete(id); }
    }
  }

  /** Copy only terminal history, never execution state or the workspace itself. */
  async forkSession(sessionId: string, throughTurnId?: string): Promise<string> {
    if (!validId(sessionId)) throw new Error("Invalid session ID");
    if (throughTurnId !== undefined && !validId(throughTurnId)) throw new Error("Invalid fork checkpoint turn ID");
    if (sessionId.startsWith("orchestration-")) throw new Error("Cannot fork an orchestration session");

    return this.withWriter(sessionId, false, async () => this.transaction(() => {
      const sourceKey = [...this.namespace, sessionId] as const;
      const checkpoint = this.db.prepare(`
        SELECT t.seq FROM turns t
        WHERE t.workspace = ? AND t.profile = ? AND t.session_id = ?
          AND (? IS NULL OR t.id = ?)
          AND EXISTS (SELECT 1 FROM events e WHERE e.turn_seq = t.seq AND e.type = 'complete')
        ORDER BY t.seq DESC LIMIT 1
      `).get(...sourceKey, throughTurnId ?? null, throughTurnId ?? null);
      if (!checkpoint) throw new Error("Completed turn checkpoint not found in this session");

      const destination = randomUUID();
      const destinationKey = [...this.namespace, destination] as const;
      const turns = new Map<string, ForkTurn>();
      const events = new Map<string, ForkEvent>();
      const readEvents = this.db.prepare(`
        SELECT e.id, e.type, e.body, o.content FROM events e LEFT JOIN outputs o ON o.event_id = e.id
        WHERE e.turn_seq = ? ORDER BY e.seq
      `);
      const insertTurn = this.db.prepare("INSERT INTO turns (workspace, profile, session_id, id) VALUES (?, ?, ?, ?)");
      const insertEvent = this.db.prepare("INSERT INTO events (turn_seq, id, type, body) VALUES (?, ?, ?, ?)");
      const insertOutput = this.db.prepare("INSERT INTO outputs VALUES (?, ?)");
      this.db.prepare("INSERT INTO sessions (workspace, profile, id) VALUES (?, ?, ?)").run(...destinationKey);
      for (const row of this.db.prepare(`
        SELECT seq, id FROM turns WHERE workspace = ? AND profile = ? AND session_id = ? AND seq <= ? ORDER BY seq
      `).all(...sourceKey, checkpoint.seq)) {
        if (!validId(row.id)) invalidHistory();
        const copy = copyTurn(readEvents.all(row.seq) as ForkRow[], {
          session: sessionId, turn: row.id, workspace: this.scope.workspace, profile: this.scope.profile,
        }, destination, turns, events);
        const seq = insertTurn.run(...destinationKey, copy.id).lastInsertRowid;
        for (const event of copy.events) {
          insertEvent.run(seq, event.id, event.type, event.body);
          if (event.content !== null) insertOutput.run(event.id, event.content);
        }
      }
      return destination;
    }));
  }

  async appendEvents(sessionId: string, turnId: string, events: readonly RunEvent[]): Promise<void> {
    if (!this.held.has(sessionId)) throw new Error("Session writer required");
    for (const event of events) {
      if (event.sessionId !== sessionId || event.turnId !== turnId || !event.id) throw new Error("Event identity mismatch");
    }
    if (!events.length) return;
    const batch = events.map(separate).map(({ event, content }) => ({
      id: event.id, type: event.type, body: JSON.stringify(event), content,
    }));
    const key = [...this.namespace, sessionId, turnId] as const;
    this.transaction(() => {
      this.db.prepare("INSERT OR IGNORE INTO turns (workspace, profile, session_id, id) VALUES (?, ?, ?, ?)").run(...key);
      const seq = Number(this.db.prepare("SELECT seq FROM turns WHERE workspace = ? AND profile = ? AND session_id = ? AND id = ?")
        .get(...key)?.seq);
      const insert = this.db.prepare("INSERT INTO events (turn_seq, id, type, body) VALUES (?, ?, ?, ?)");
      const blob = this.db.prepare("INSERT INTO outputs VALUES (?, ?)");
      for (const { id, type, body, content } of batch) {
        insert.run(seq, id, type, body);
        if (content !== undefined) blob.run(id, content);
      }
    });
  }

  async listSessions(): Promise<SessionListing[]> {
    return this.db.prepare(`
      SELECT s.id, t.id AS turn_id,
        (SELECT json_extract(e.body, '$.data.status') FROM events e
          WHERE e.turn_seq = t.seq AND e.type = 'complete' ORDER BY e.seq DESC LIMIT 1) AS status,
        (SELECT json_extract(e.body, '$.data.model') FROM events e
          WHERE e.turn_seq = t.seq AND e.type = 'start' ORDER BY e.seq LIMIT 1) AS model,
        NOT EXISTS (SELECT 1 FROM events e WHERE e.turn_seq = t.seq AND e.type = 'complete') AS resumable
      FROM sessions s LEFT JOIN turns t ON t.seq = (
        SELECT MAX(seq) FROM turns WHERE workspace = s.workspace AND profile = s.profile AND session_id = s.id
      )
      WHERE s.workspace = ? AND s.profile = ? ORDER BY t.seq DESC, s.id
    `).all(...this.namespace).map((row) => ({
      sessionId: String(row.id), latestTurnId: row.turn_id === null ? null : String(row.turn_id),
      resumable: row.turn_id !== null && row.resumable === 1,
      ...(typeof row.model === "string" ? { model: row.model } : {}),
      ...(typeof row.status === "string" ? { status: row.status } : {}),
    }));
  }

  async listResumable(): Promise<{ sessionId: string; turnId: string }[]> {
    return (await this.listSessions()).flatMap(({ sessionId, latestTurnId, resumable }) =>
      resumable && latestTurnId !== null ? [{ sessionId, turnId: latestTurnId }] : []);
  }

  /** User choices remembered per session; missing or unrecognized values stay unset. */
  async readSessionSettings(sessionId: string): Promise<SessionSettings> {
    if (!validId(sessionId)) throw new Error("Invalid session ID");
    const row = this.db.prepare("SELECT mode, permission_tier AS permissionTier, pin FROM sessions " +
      "WHERE workspace = ? AND profile = ? AND id = ?").get(...this.namespace, sessionId);
    if (!row) throw new Error("Session not found in this workspace and profile");
    const record = row as Record<string, unknown>;
    const settings: SessionSettings = {};
    if (isDailyMode(record.mode)) settings.mode = record.mode;
    const tier = record.permissionTier;
    if (tier === 0 || tier === 1 || tier === 2) settings.permissionTier = tier;
    if (typeof record.pin === "string" && record.pin) settings.pin = record.pin;
    return settings;
  }

  async saveSessionSettings(sessionId: string, settings: SessionSettings): Promise<void> {
    if (!validId(sessionId)) throw new Error("Invalid session ID");
    const { mode, permissionTier, pin } = settings ?? {};
    if (mode !== undefined && !isDailyMode(mode)) throw new Error("Invalid session mode");
    if (permissionTier !== undefined && ![0, 1, 2].includes(permissionTier)) {
      throw new Error("Invalid session permission tier");
    }
    if (pin !== undefined && typeof pin !== "string") throw new Error("Invalid session pin");
    this.transaction(() => {
      const result = this.db.prepare("UPDATE sessions SET mode = ?, permission_tier = ?, pin = ? " +
        "WHERE workspace = ? AND profile = ? AND id = ?")
        .run(mode ?? null, permissionTier ?? null, pin ?? null, ...this.namespace, sessionId);
      if (!result.changes) throw new Error("Session not found in this workspace and profile");
    });
  }

  async readSession(sessionId: string, turnId: string): Promise<RunEvent[] | null> {
    const events = this.db.prepare(`
      SELECT e.body FROM turns t JOIN events e ON e.turn_seq = t.seq
      WHERE t.workspace = ? AND t.profile = ? AND t.session_id = ? AND t.id = ? ORDER BY e.seq
    `).all(...this.namespace, sessionId, turnId);
    return events.length ? events.map((row) => JSON.parse(String(row.body)) as RunEvent) : null;
  }

  async readHistory(sessionId: string): Promise<RunEvent[]> {
    return this.db.prepare(`
      SELECT e.body FROM turns t JOIN events e ON e.turn_seq = t.seq
      WHERE t.workspace = ? AND t.profile = ? AND t.session_id = ? ORDER BY t.seq, e.seq
    `).all(...this.namespace, sessionId).map((row) => JSON.parse(String(row.body)) as RunEvent);
  }

  /** Bounded presentation page; model context and recovery use the full journal. */
  readHistoryPage(sessionId: string, before = Number.MAX_SAFE_INTEGER) {
    const rows = this.db.prepare(`
      SELECT e.seq, e.body FROM turns t JOIN events e ON e.turn_seq = t.seq
      WHERE t.workspace = ? AND t.profile = ? AND t.session_id = ? AND e.seq < ?
         AND (e.type IN ('start', 'delta', 'tool-call', 'tool-intent', 'tool-result', 'model-round', 'steering', 'complete', 'error')
           OR (e.type = 'execution-checkpoint' AND json_extract(e.body, '$.data.pauseReason') IS NOT NULL)
           OR (e.type IN ('approval', 'recovery') AND json_extract(e.body, '$.callId') IS NOT NULL))
      ORDER BY e.seq DESC LIMIT 161
    `).all(...this.namespace, sessionId, before);
    const window = rows.slice(0, 160);
    return { before: rows.length > window.length ? Number(window.at(-1)!.seq) : undefined,
      events: window.reverse().map((row) => JSON.parse(String(row.body)) as RunEvent) };
  }

  async readOutput(sessionId: string, ref: string): Promise<string | null> {
    const row = this.db.prepare(`
      SELECT o.content FROM outputs o JOIN events e ON e.id = o.event_id JOIN turns t ON t.seq = e.turn_seq
      WHERE t.workspace = ? AND t.profile = ? AND t.session_id = ? AND o.event_id = ?
    `).get(...this.namespace, sessionId, ref);
    return row ? String(row.content) : null;
  }

  /** Inspect bounded, already-journaled chunks even when the process lost its result. */
  readToolOutput(sessionId: string, turnId: string, callId: string) {
    const rows = this.db.prepare(`
      SELECT COALESCE(o.content, json_extract(e.body, '$.data.text')) AS text
      FROM turns t JOIN events e ON e.turn_seq = t.seq LEFT JOIN outputs o ON o.event_id = e.id
      WHERE t.workspace = ? AND t.profile = ? AND t.session_id = ? AND t.id = ?
        AND e.type = 'tool-output' AND json_extract(e.body, '$.callId') = ?
      ORDER BY e.seq DESC LIMIT 257
    `).all(...this.namespace, sessionId, turnId, callId);
    if (!rows.length) return undefined;
    const text = rows.slice(0, 256).reverse().map((row) => String(row.text)).join("");
    const limit = 16 * 1024;
    return (rows.length === 257 || text.length > limit ? "[earlier output omitted]\n" : "") + text.slice(-limit);
  }

  close() {
    if (this.held.size) throw new Error("Cannot close a session store with an active writer");
    this.db.close();
  }
}
