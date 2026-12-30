import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, readdir, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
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
    const entry = JSON.parse(await readFile(resolve(dir, `${latest}.json`), 'utf8')) as JournalEntry<T>;
    if (!entry || entry.revision !== latest || !Object.hasOwn(entry, 'value')) throw new Error('Invalid journal entry');
    return entry;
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
