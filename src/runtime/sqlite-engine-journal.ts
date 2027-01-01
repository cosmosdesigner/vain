import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { validateRunEvent } from "../sdk/index.js";
import type { EngineEvent, EngineJournal } from "./engine.js";

function isId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.isWellFormed() && !value.includes("\0");
}

function decodeEvent(body: string, sessionId: string, turnId: string): EngineEvent {
  const event: EngineEvent = JSON.parse(body);
  if (!validateRunEvent(event) || event.sessionId !== sessionId || event.turnId !== turnId ||
      !isId(event.id) || (event.callId !== undefined && !isId(event.callId))) {
    throw new TypeError("Invalid SQLite engine journal event or event identity");
  }
  return event;
}

/** Offline journal using an already open, host-owned SQLite connection. */
export function createSqliteEngineJournal(db: DatabaseSync, consumerId: string): EngineJournal {
  if (!isId(consumerId)) throw new TypeError("Invalid SQLite engine journal consumer ID");
  const writer = new AsyncLocalStorage<{ sessionId: string; turnId: string; owner: string }>();

  function key(sessionId: string, turnId: string) {
    if (!isId(sessionId) || !isId(turnId)) throw new TypeError("Invalid SQLite engine journal turn identity");
    return [consumerId, sessionId, turnId] as const;
  }

  function requireAutocommit() {
    if (!db.isOpen || db.isTransaction) {
      throw new Error("SQLite engine journal requires an open connection outside host transactions");
    }
  }

  // Only synchronous work goes in a SQL transaction. A driver holds a row, not a transaction.
  function transaction(operation: () => void) {
    requireAutocommit();
    db.exec("BEGIN IMMEDIATE");
    try {
      operation();
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }

  transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS main.vain_engine_events_v1 (
      consumer_id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      position INTEGER NOT NULL CHECK (position > 0), event_id TEXT NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY (consumer_id, session_id, turn_id, position),
      UNIQUE (consumer_id, session_id, turn_id, event_id)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS main.vain_engine_writers_v1 (
      consumer_id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, owner TEXT NOT NULL,
      PRIMARY KEY (consumer_id, session_id, turn_id)
    ) STRICT, WITHOUT ROWID;
  `));

  const last = db.prepare(`SELECT COALESCE(MAX(position), 0) AS position FROM main.vain_engine_events_v1
    WHERE consumer_id = ? AND session_id = ? AND turn_id = ?`);
  const insert = db.prepare(`INSERT INTO main.vain_engine_events_v1
    (consumer_id, session_id, turn_id, position, event_id, body) VALUES (?, ?, ?, ?, ?, ?)`);
  const read = db.prepare(`SELECT position, event_id, body FROM main.vain_engine_events_v1
    WHERE consumer_id = ? AND session_id = ? AND turn_id = ? ORDER BY position`);
  const acquire = db.prepare(`INSERT INTO main.vain_engine_writers_v1 (consumer_id, session_id, turn_id, owner)
    VALUES (?, ?, ?, ?) ON CONFLICT (consumer_id, session_id, turn_id) DO NOTHING`);
  const lookup = db.prepare(`SELECT owner FROM main.vain_engine_writers_v1
    WHERE consumer_id = ? AND session_id = ? AND turn_id = ?`);
  const release = db.prepare(`DELETE FROM main.vain_engine_writers_v1
    WHERE consumer_id = ? AND session_id = ? AND turn_id = ? AND owner = ?`);

  function writerConflict() {
    return new Error("SQLite engine journal writer conflict");
  }

  return {
    async withTurn({ sessionId, turnId }, operation) {
      const turnKey = key(sessionId, turnId);
      requireAutocommit();
      const owner = randomUUID();
      if (Number(acquire.run(...turnKey, owner).changes) !== 1) throw writerConflict();
      try {
        return await writer.run({ sessionId, turnId, owner }, operation);
      } finally {
        requireAutocommit();
        if (Number(release.run(...turnKey, owner).changes) !== 1) throw writerConflict();
      }
    },
    async appendEvents(sessionId, turnId, events) {
      const turnKey = key(sessionId, turnId);
      if (!Array.isArray(events)) throw new TypeError("Expected an SQLite engine journal event batch");
      const batch = Array.from(events, (event: EngineEvent) => {
        const body = JSON.stringify(event, (_key, value: unknown) => {
          if (typeof value === "function" || typeof value === "symbol" ||
              (typeof value === "number" && !Number.isFinite(value))) {
            throw new TypeError("Expected finite JSON data in an SQLite engine journal event");
          }
          return value;
        });
        if (typeof body !== "string") throw new TypeError("Expected an SQLite engine journal event");
        return { body, id: decodeEvent(body, sessionId, turnId).id };
      });
      if (!batch.length) return;
      const held = writer.getStore();
      if (held && (held.sessionId !== sessionId || held.turnId !== turnId)) throw writerConflict();
      transaction(() => {
        if (lookup.get(...turnKey)?.owner !== held?.owner) throw writerConflict();
        const position = last.get(...turnKey)?.position;
        if (typeof position !== "number" || !Number.isSafeInteger(position + batch.length)) {
          throw new Error("Invalid SQLite engine journal position");
        }
        for (const [index, { body, id }] of batch.entries()) {
          if (Number(insert.run(...turnKey, position + index + 1, id, body).changes) !== 1) {
            throw new Error("SQLite engine journal event was not appended");
          }
        }
      });
    },
    async readSession(sessionId, turnId) {
      const turnKey = key(sessionId, turnId);
      requireAutocommit();
      const rows = read.all(...turnKey);
      return rows.length ? rows.map(({ position, event_id, body }, index) => {
        if (position !== index + 1 || typeof body !== "string") throw new Error("Invalid SQLite engine journal row");
        const event = decodeEvent(body, sessionId, turnId);
        if (event.id !== event_id) throw new Error("Invalid SQLite engine journal event ID");
        return event;
      }) : null;
    },
  };
}
