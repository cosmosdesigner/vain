import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { AgentDefinition, AgentExecution } from "./agents.js";
import { compareAgentKeys } from "./agents-model.js";

export interface AgentStore {
  register(definition: AgentDefinition): boolean;
  list(): AgentDefinition[];
  get(id: string, version?: number): AgentDefinition | undefined;
  retire(id: string): boolean;
  allocated(runId: string): number;
  allocate(runId: string, limit: number, definition?: AgentDefinition): boolean;
  saveExecution(execution: AgentExecution): void;
  getExecution(id: string): AgentExecution | undefined;
  close(): void;
}

function memoryStore(): AgentStore {
  const definitions = new Map<string, { latest: number; retired: boolean; versions: Map<number, AgentDefinition> }>();
  const executions = new Map<string, AgentExecution>();
const counts = new Map<string, number>();
  function get(id: string, version?: number) {
    const entry = definitions.get(id);
    if (!entry || (version === undefined && entry.retired)) return undefined;
    return structuredClone(entry.versions.get(version ?? entry.latest));
  }
  function register(definition: AgentDefinition) {
    let entry = definitions.get(definition.id);
    if (entry && entry.latest >= definition.version) return false;
    if (!entry) {
      entry = { latest: 0, retired: false, versions: new Map() };
      definitions.set(definition.id, entry);
    }
    entry.latest = definition.version;
    entry.retired = false;
    entry.versions.set(definition.version, structuredClone(definition));
    return true;
  }
  return {
    register, get,
    list: () => [...definitions.keys()].sort(compareAgentKeys).flatMap((id) => get(id) ?? []),
    retire(id) {
      const entry = definitions.get(id);
      if (!entry || entry.retired) return false;
      entry.retired = true;
      return true;
    },
    allocated: (runId) => counts.get(runId) ?? 0,
    allocate(runId, limit, definition) {
      const count = counts.get(runId) ?? 0;
      if (count >= limit) return false;
      if (definition && !register(definition)) throw new Error("Agent definition version must increase");
      counts.set(runId, count + 1);
      return true;
    },
    saveExecution(execution) {
      if (executions.has(execution.id)) throw new Error("Duplicate agent execution ID");
      executions.set(execution.id, structuredClone(execution));
    },
    getExecution: (id) => structuredClone(executions.get(id)),
    close() { definitions.clear(); executions.clear(); counts.clear(); },
  };
}

function decode<T>(row?: Record<string, unknown>): T | undefined {
  return row ? JSON.parse(String(row.body)) as T : undefined;
}

function sqliteStore(path: string, consumer: string): AgentStore {
  // Match the existing host store's expectations for SQLite files in trusted directories.
  try { closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || (file.mode & 0o077)) {
    throw new Error("Agent registry database must be a private regular file (0600) in a trusted directory");
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout = 2500;
      CREATE TABLE IF NOT EXISTS agent_definitions (
        consumer TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL,
        retired INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL,
        PRIMARY KEY (consumer, id, version)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS agent_executions (
        consumer TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY (consumer, id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS agent_allocations (
        consumer TEXT NOT NULL, run_id TEXT NOT NULL, allocation_count INTEGER NOT NULL,
        PRIMARY KEY (consumer, run_id)
      ) STRICT;
    `);
    const add = db.prepare(`
      INSERT INTO agent_definitions (consumer,id,version,body)
      SELECT ?,?,?,? WHERE NOT EXISTS (
        SELECT 1 FROM agent_definitions WHERE consumer=? AND id=? AND version>=?
      )`);
    const latest = db.prepare(`
      SELECT body FROM agent_definitions WHERE consumer=? AND id=? AND retired=0 AND version=(
        SELECT MAX(version) FROM agent_definitions WHERE consumer=? AND id=?
      )`);
    const byVersion = db.prepare("SELECT body FROM agent_definitions WHERE consumer=? AND id=? AND version=?");
    const list = db.prepare(`
      SELECT body FROM agent_definitions AS d WHERE d.consumer=? AND d.retired=0 AND d.version=(
        SELECT MAX(version) FROM agent_definitions WHERE consumer=d.consumer AND id=d.id
      ) ORDER BY id`);
    const retire = db.prepare(`
      UPDATE agent_definitions SET retired=1 WHERE consumer=? AND id=? AND retired=0 AND version=(
        SELECT MAX(version) FROM agent_definitions WHERE consumer=? AND id=?
      )`);
    const count = db.prepare("SELECT allocation_count FROM agent_allocations WHERE consumer=? AND run_id=?");
    const allocate = db.prepare(`
      INSERT INTO agent_allocations (consumer,run_id,allocation_count) SELECT ?,?,1 WHERE ?>0
      ON CONFLICT (consumer,run_id) DO UPDATE SET allocation_count=allocation_count+1 WHERE allocation_count<?`);
    const save = db.prepare("INSERT INTO agent_executions (consumer,id,body) VALUES (?,?,?)");
    const execution = db.prepare("SELECT body FROM agent_executions WHERE consumer=? AND id=?");
    const register = (definition: AgentDefinition) => {
      const { id, version } = definition;
      return Number(add.run(consumer, id, version, JSON.stringify(definition), consumer, id, version).changes) === 1;
    };
    return {
      register,
      get: (id, version) => decode<AgentDefinition>(version === undefined ?
        latest.get(consumer, id, consumer, id) : byVersion.get(consumer, id, version)),
      list: () => list.all(consumer).map((row) => decode<AgentDefinition>(row)!)
        .sort((a, b) => compareAgentKeys(a.id, b.id)),
      retire: (id) => Number(retire.run(consumer, id, consumer, id).changes) === 1,
      allocated: (runId) => Number(count.get(consumer, runId)?.allocation_count ?? 0),
      allocate(runId, limit, definition) {
        const increment = () => Number(allocate.run(consumer, runId, limit, limit).changes) === 1;
        if (!definition) return increment();
        db.exec("BEGIN IMMEDIATE");
        try {
          const reserved = increment();
          if (reserved && !register(definition)) throw new Error("Agent definition version must increase");
          db.exec("COMMIT");
          return reserved;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      saveExecution: (value) => { save.run(consumer, value.id, JSON.stringify(value)); },
      getExecution: (id) => decode<AgentExecution>(execution.get(consumer, id)),
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function createAgentStore(consumer: string, path?: string): AgentStore {
  return path === undefined ? memoryStore() : sqliteStore(path, consumer);
}
