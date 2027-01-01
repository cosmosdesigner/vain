import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, readdir, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { orchestrationIdentifier } from './orchestration-plan.js';

export interface JournalKey {
  consumerId: string;
  runId: string;
}

export interface JournalEntry<T> {
  revision: number;
  value: T;
}

export interface OrchestrationJournal<T> {
  read(key: JournalKey): Promise<JournalEntry<T> | undefined>;
  /** null asserts that no run exists; otherwise writes only after the indicated revision. */
  commit(key: JournalKey, expected: number | null, value: T): Promise<JournalEntry<T>>;
}

export class JournalConflictError extends Error {
  constructor() {
    super('Orchestration journal revision changed');
    this.name = 'JournalConflictError';
  }
}

function keyParts({ consumerId, runId }: JournalKey): [string, string] {
  if (!orchestrationIdentifier(consumerId) || !orchestrationIdentifier(runId)) throw new Error('Invalid journal key');
  return [consumerId, runId].map(part => Buffer.from(part).toString('hex')) as [string, string];
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function nextRevision(expected: number | null): number {
  if (expected !== null && (!Number.isSafeInteger(expected) || expected < 0 || expected === Number.MAX_SAFE_INTEGER)) {
    throw new Error('Invalid journal revision');
  }
  return expected === null ? 0 : expected + 1;
}

function decodeEntry<T>(payload: string, revision: number): JournalEntry<T> {
  const entry = JSON.parse(payload) as JournalEntry<T>;
  if (!entry || entry.revision !== revision || !Object.hasOwn(entry, 'value')) throw new Error('Invalid journal entry');
  return entry;
}

export function createMemoryOrchestrationJournal<T>(): OrchestrationJournal<T> {
  const entries = new Map<string, JournalEntry<T>>();
  return {
    async read(key) {
      const entry = entries.get(keyParts(key).join('/'));
      return entry && structuredClone(entry);
    },
    async commit(key, expected, value) {
      const id = keyParts(key).join('/');
      const previous = entries.get(id);
      if ((previous?.revision ?? null) !== expected) throw new JournalConflictError();
      const entry = { revision: nextRevision(expected), value: structuredClone(value) };
      entries.set(id, entry);
      return structuredClone(entry);
    },
  };
}

/** Append-only, single-host journal. Atomic link provides revision CAS across handles/processes. */
export function createFileOrchestrationJournal<T>(directory: string): OrchestrationJournal<T> {
  const root = resolve(directory);
  const path = (key: JournalKey) => resolve(root, ...keyParts(key));
  async function syncDirectory(directory: string): Promise<void> {
    const handle = await open(directory, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  }
  async function read(key: JournalKey): Promise<JournalEntry<T> | undefined> {
    const dir = path(key);
    let names: string[];
    try { names = await readdir(dir); } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
    const latest = names.reduce((max, name) => {
      const match = /^(0|[1-9]\d*)\.json$/.exec(name);
      return match ? Math.max(max, Number(match[1])) : max;
    }, -1);
    if (latest < 0) return undefined;
    if (!Number.isSafeInteger(latest)) throw new Error('Invalid journal filename');
    return decodeEntry<T>(await readFile(resolve(dir, `${latest}.json`), 'utf8'), latest);
  }
  return {
    read,
    async commit(key, expected, value) {
      const revision = nextRevision(expected);
      const dir = path(key);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if ((await read(key))?.revision !== (expected ?? undefined)) throw new JournalConflictError();
      const entry = { revision, value };
      const payload = JSON.stringify(entry);
      const temporary = resolve(dir, `.pending-${randomUUID()}`);
      const handle = await open(temporary, 'wx', 0o600);
      try {
        try {
          await handle.writeFile(payload, 'utf8');
          await handle.sync();
        } finally { await handle.close(); }
        try { await link(temporary, resolve(dir, `${revision}.json`)); } catch (error) {
          if (errorCode(error) === 'EEXIST') throw new JournalConflictError();
          throw error;
        }
        await syncDirectory(dir);
        if (revision === 0) {
          await syncDirectory(resolve(dir, '..'));
          await syncDirectory(root);
          await syncDirectory(resolve(root, '..'));
        }
      } finally { await unlink(temporary); }
      return JSON.parse(payload) as JournalEntry<T>;
    },
  };
}

/** Latest snapshot per key, with atomic revision CAS on a host-owned SQLite connection. */
export function createSqliteOrchestrationJournal<T>(db: DatabaseSync): OrchestrationJournal<T> {
  function requireAutocommit() {
    if (!db.isOpen || db.isTransaction) {
      throw new Error('SQLite orchestration journal requires an open connection outside host transactions');
    }
  }

  requireAutocommit();
  db.exec(`CREATE TABLE IF NOT EXISTS main.vain_orchestration_snapshots_v1 (
    consumer_id TEXT NOT NULL, run_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991), body TEXT NOT NULL,
    PRIMARY KEY (consumer_id, run_id)
  ) STRICT, WITHOUT ROWID`);
  const select = db.prepare(`SELECT revision, body FROM main.vain_orchestration_snapshots_v1
    WHERE consumer_id = ? AND run_id = ?`);
  const insert = db.prepare(`INSERT INTO main.vain_orchestration_snapshots_v1 (consumer_id, run_id, revision, body)
    VALUES (?, ?, ?, ?) ON CONFLICT (consumer_id, run_id) DO NOTHING`);
  const update = db.prepare(`UPDATE main.vain_orchestration_snapshots_v1 SET revision = ?, body = ?
    WHERE consumer_id = ? AND run_id = ? AND revision = ? AND body = ?`);

  function current(parts: ReturnType<typeof keyParts>) {
    requireAutocommit();
    const row = select.get(...parts);
    if (!row) return undefined;
    const { revision, body } = row;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 || typeof body !== 'string') {
      throw new Error('Invalid journal entry');
    }
    return { body, entry: decodeEntry<T>(body, revision) };
  }

  return {
    async read(key) {
      requireAutocommit();
      return current(keyParts(key))?.entry;
    },
    async commit(key, expected, value) {
      requireAutocommit();
      const revision = nextRevision(expected);
      const parts = keyParts(key);
      const previous = current(parts);
      if ((previous?.entry.revision ?? null) !== expected) throw new JournalConflictError();

      const payload = JSON.stringify({ revision, value });
      const entry = decodeEntry<T>(payload, revision);
      // Getters and toJSON can run host code. Recheck before the single atomic SQL write.
      requireAutocommit();
      const result = previous
        ? update.run(revision, payload, ...parts, previous.entry.revision, previous.body)
        : insert.run(...parts, revision, payload);
      if (Number(result.changes) !== 1) throw new JournalConflictError();
      return entry;
    },
  };
}
