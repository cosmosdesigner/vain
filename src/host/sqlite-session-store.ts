import { randomUUID } from "node:crypto";
import { privateSessionFile } from "./private-state.js";
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { RunEvent, SessionStore } from "../sdk/index.js";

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

export interface SessionListing {
  sessionId: string;
  latestTurnId: string | null;
  resumable: boolean;
  model?: string;
  status?: string;
}

/** One connection is scoped to a canonical workspace and one trusted profile. */
export class SqliteSessionStore implements SessionStore {
  private readonly db: DatabaseSync;
  private readonly owner = randomUUID();
  private readonly held = new Set<string>();

  constructor(path: string, private readonly scope: { workspace: string; profile: "local" | "personal" | "work" }) {
    this.scope = { ...scope };
    try { closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)); }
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
      if (create) this.db.prepare("INSERT OR IGNORE INTO sessions VALUES (?, ?, ?)").run(...key);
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
