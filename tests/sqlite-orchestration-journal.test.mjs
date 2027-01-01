import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  createFileOrchestrationJournal, createOrchestrator, createRegistry, createSqliteOrchestrationJournal,
  JournalConflictError,
} from "vain/runtime/v1";

const key = { consumerId: "Tenant", runId: "Run" };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "vain-orchestration-sqlite-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, "journal.db") };
}

async function withDb(file, operation) {
  const db = new DatabaseSync(file);
  try { return await operation(db); } finally { db.close(); }
}

test("SQLite orchestration CAS isolates consumer/run keys and survives closing both connections", async t => {
  const { file } = await fixture(t);
  const isolated = [{ ...key, consumerId: "tenant" }, { ...key, runId: "run" }];
  await withDb(file, leftDb => withDb(file, async rightDb => {
    const left = createSqliteOrchestrationJournal(leftDb);
    const right = createSqliteOrchestrationJournal(rightDb);
    assert.equal(await right.read(key), undefined);
    for (const [expected, revision] of [[null, 0], [0, 1]]) {
      // Commit on the other connection after the first read, while the losing writer serializes.
      let winner;
      const loser = left.commit(key, expected, { toJSON() {
        assert.equal(leftDb.isTransaction, false);
        winner = right.commit(key, expected, `winner-${revision}`);
        return "stale";
      } });
      await assert.rejects(loser, JournalConflictError);
      assert.deepEqual(await winner, { revision, value: `winner-${revision}` });
      assert.deepEqual(await left.read(key), { revision, value: `winner-${revision}` });
    }
    for (const [index, other] of isolated.entries()) {
      assert.equal(await left.read(other), undefined);
      await right.commit(other, null, index);
    }
    await assert.rejects(right.commit(key, 0, "overwrite"), JournalConflictError);
  }));
  await withDb(file, async db => {
    const journal = createSqliteOrchestrationJournal(db);
    assert.deepEqual(await journal.read(key), { revision: 1, value: "winner-1" });
    assert.deepEqual(await Promise.all(isolated.map(id => journal.read(id))), [
      { revision: 0, value: 0 }, { revision: 0, value: 1 },
    ]);
  });
});

test("SQLite orchestration validates keys, revisions and JSON without publishing invalid snapshots", async t => {
  const { dir, file } = await fixture(t);
  const fileJournal = createFileOrchestrationJournal(join(dir, "snapshots"));
  await withDb(file, async db => {
    const journal = createSqliteOrchestrationJournal(db);
    for (const id of [{ ...key, consumerId: "../Tenant" }, { ...key, runId: "r\0un" }]) {
      await assert.rejects(journal.read(id), /Invalid journal key/);
      await assert.rejects(journal.commit(id, null, {}), /Invalid journal key/);
    }
    for (const revision of [-1, 0.1, "0", Number.MAX_SAFE_INTEGER]) {
      await assert.rejects(journal.commit(key, revision, {}), /Invalid journal revision/);
    }
    for (const value of [undefined, 1n, { toJSON() { throw new Error("serialization failed"); } }]) {
      await assert.rejects(journal.commit(key, null, value));
      assert.equal(await journal.read(key), undefined);
    }
    const value = { omitted: undefined, array: [undefined, NaN, Infinity], date: new Date(0) };
    const expected = await fileJournal.commit(key, null, value);
    const written = await journal.commit(key, null, value);
    assert.deepEqual(written, expected);
    written.value.array.push("not persisted");
    assert.deepEqual(await journal.read(key), expected);

    db.exec("UPDATE vain_orchestration_snapshots_v1 SET body = '{\"revision\":9,\"value\":null}'");
    await assert.rejects(journal.read(key), /Invalid journal entry/);
    await assert.rejects(journal.commit(key, 0, {}), /Invalid journal entry/);
  });
});

test("SQLite orchestration never writes inside a host transaction, including one opened during serialization", async t => {
  const { file } = await fixture(t);
  await withDb(file, leftDb => withDb(file, async rightDb => {
    const left = createSqliteOrchestrationJournal(leftDb);
    const right = createSqliteOrchestrationJournal(rightDb);
    leftDb.exec("BEGIN");
    assert.throws(() => createSqliteOrchestrationJournal(leftDb), /outside host transactions/);
    await assert.rejects(left.read(key), /outside host transactions/);
    let serialized = 0;
    await assert.rejects(left.commit(key, null, { toJSON() { serialized++; return "no"; } }), /outside host transactions/);
    assert.equal(serialized, 0);
    assert.equal(leftDb.isTransaction, true);
    leftDb.exec("ROLLBACK");
    await assert.rejects(left.commit(key, null, { toJSON() {
      serialized++;
      leftDb.exec("BEGIN");
      return "no";
    } }), /outside host transactions/);
    assert.equal(serialized, 1);
    assert.equal(leftDb.isTransaction, true);
    leftDb.exec("COMMIT");
    assert.equal(await right.read(key), undefined);
  }));
});

test("an orchestrator resumes a clarified multi-agent plan on a reopened SQLite connection", async t => {
  const { file } = await fixture(t);
  const local = { id: "local", model: "fixture", provider: "fixture", destination: "memory",
    remote: false, available: true, protocolCompatible: true, contextWindow: 16_384, capabilities: [] };
  const tasks = ["first", "second"].map(id => ({
    id, objective: id, dependsOn: [], capabilities: [], toolNames: [], resourceIds: [], acceptance: ["Return the task ID."],
  }));
  const registry = createRegistry({ consumerId: key.consumerId });
  t.after(() => registry.close());
  registry.register({ id: "reader", version: 1, instructions: "Return the task ID.", capabilities: [], tools: [],
    model: {}, budget: { modelRounds: 2, toolCalls: 1, timeoutMs: 10_000 } });
  let modelCalls = 0;
  const factory = db => createOrchestrator({
    consumerId: key.consumerId, registry, journal: createSqliteOrchestrationJournal(db), factoryMode: "disabled",
    routing: { candidates: [local], destinations: [local], localOnly: true },
    modelFor: () => ({ objective }) => {
      modelCalls++;
      if (objective.startsWith("Return just one JSON object")) {
        return { text: JSON.stringify(objective.includes("confirmed-scope")
          ? { kind: "delegate", tasks } : { kind: "clarify", question: "Which scope?" }) };
      }
      return { text: JSON.parse(objective).objective };
    },
    verify({ task, answer }) {
      if (task.id !== "orchestration-result") return { ok: answer === task.id, evidence: answer };
      const evidence = JSON.parse(answer).map(item => item.evidence);
      return { ok: evidence.join(",") === "first,second", evidence };
    },
  });

  const paused = await withDb(file, async db => {
    const orchestration = factory(db);
    try {
      const result = await orchestration.run({ runId: key.runId, objective: "Check the proposed scope",
        acceptance: ["Verify both tasks."] }).result;
      assert.equal(result.status, "clarification", result.reason);
      assert.equal(result.clarification, "Which scope?");
      return result;
    } finally { orchestration.close(); }
  });
  const completed = await withDb(file, async db => {
    const orchestration = factory(db);
    try {
      assert.deepEqual(await orchestration.status(key.runId), paused);
      const result = await orchestration.resume({ runId: key.runId, clarification: "confirmed-scope" }).result;
      assert.equal(result.status, "completed", result.reason);
      assert.deepEqual(result.finalEvidence, ["first", "second"]);
      assert.notEqual(result.tasks.first.agent.instanceId, result.tasks.second.agent.instanceId);
      return result;
    } finally { orchestration.close(); }
  });
  const before = modelCalls;
  await withDb(file, async db => {
    const orchestration = factory(db);
    try {
      assert.deepEqual(await orchestration.status(key.runId), completed);
      assert.deepEqual(await orchestration.resume({ runId: key.runId }).result, completed);
      assert.equal(modelCalls, before);
    } finally { orchestration.close(); }
  });
});
