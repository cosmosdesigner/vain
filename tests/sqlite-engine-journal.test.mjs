import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createEngine, createSqliteEngineJournal } from "vain/runtime/v1";

const ids = { sessionId: "inventory", turnId: "restock" };
const { sessionId, turnId } = ids;
const consumer = "warehouse-a";
const delta = (id, text = id) => ({ ...ids, id, type: "delta", data: { delta: text } });

async function databasePath(t) {
  const dir = await mkdtemp(join(tmpdir(), "vain-engine-sqlite-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "journal.db");
}

function child(file, script, expectedExit = 0) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { DatabaseSync } from "node:sqlite";
    import { createEngine, createSqliteEngineJournal } from "vain/runtime/v1";
    const [file] = process.argv.slice(1);
    const db = new DatabaseSync(file);
    const consumer = ${JSON.stringify(consumer)};
    const ids = ${JSON.stringify(ids)};
    const journal = createSqliteEngineJournal(db, consumer);
    ${script}
  `, "--", file], { cwd: new URL("../", import.meta.url), encoding: "utf8", timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, expectedExit, result.stderr);
  return result.stdout;
}

const tool = execute => ({
  name: "restock", description: "Record a synthetic stock replenishment", effect: "write",
  permissions: ["orders:create"], revision: "inventory-v1",
  inputSchema: { type: "object", properties: {}, additionalProperties: false }, execute,
});
const model = ({ messages }) => messages.some(({ role }) => role === "tool")
  ? { text: "Stock replenished." }
  : { calls: [{ name: "restock", input: {} }] };

// Use the same consumer tool definition and model on either side of a cold restart.
const toolProgram = `const tool = ${tool.toString()}; const model = ${model.toString()};`;

test("SQLite batches are ordered and roll back entirely on a late event ID conflict", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const journal = createSqliteEngineJournal(db, consumer);
    assert.equal(await journal.readSession(sessionId, turnId), null);
    await journal.appendEvents(sessionId, turnId, []);
    assert.equal(await journal.readSession(sessionId, turnId), null);
    const initial = [delta("first", "café\0"), delta("second")];
    await journal.appendEvents(sessionId, turnId, initial);
    await assert.rejects(journal.appendEvents(sessionId, turnId, [delta("third"), delta("second")]), /UNIQUE/i);
    assert.equal(db.isTransaction, false);
    assert.deepEqual(await journal.readSession(sessionId, turnId), initial);
    await journal.appendEvents(sessionId, turnId, [delta("third"), delta("fourth")]);
    assert.deepEqual(await journal.readSession(sessionId, turnId), [...initial, delta("third"), delta("fourth")]);
  } finally { db.close(); }
});

test("SQLite rejects invalid or mismatched identities without changing a journal", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const invalid of ["", " ", "a\0b", "\ud800", 42]) {
      assert.throws(() => createSqliteEngineJournal(db, invalid), /consumer ID/);
    }
    const journal = createSqliteEngineJournal(db, consumer);
    await assert.rejects(journal.readSession("a\0b", turnId), /turn identity/);
    await assert.rejects(journal.withTurn({ ...ids, turnId: 42 }, () => assert.fail("invalid writer acquired")), /turn identity/);
    for (const bad of [{ ...delta("bad"), sessionId: "other" }, { ...delta("bad"), turnId: undefined }, delta("\ud800")]) {
      await assert.rejects(journal.appendEvents(sessionId, turnId, [delta("good"), bad]), /event identity/);
    }
    db.exec("BEGIN");
    await assert.rejects(journal.appendEvents(sessionId, turnId, [delta("good")]), /outside host transactions/);
    assert.equal(db.isTransaction, true);
    db.exec("ROLLBACK");
    assert.equal(await journal.readSession(sessionId, turnId), null);
    await assert.rejects(journal.withTurn(ids, async () => { throw new Error("driver failed"); }), /driver failed/);
    const reopened = createSqliteEngineJournal(db, consumer);
    await reopened.withTurn(ids, () => reopened.appendEvents(sessionId, turnId, [delta("good")]));
    assert.deepEqual(await journal.readSession(sessionId, turnId), [delta("good")]);
  } finally { db.close(); }
});

test("host TEMP tables cannot shadow durable SQLite engine events or writer reservations", async t => {
  const file = await databasePath(t);
  const db = new DatabaseSync(file);
  const durable = delta("durable");
  const decoy = delta("temp");
  const key = [consumer, sessionId, turnId];
  try {
    db.exec(`
      CREATE TEMP TABLE vain_engine_events_v1 (
        consumer_id TEXT, session_id TEXT, turn_id TEXT, position INTEGER, event_id TEXT, body TEXT,
        PRIMARY KEY (consumer_id, session_id, turn_id, position)
      );
      CREATE TEMP TABLE vain_engine_writers_v1 (
        consumer_id TEXT, session_id TEXT, turn_id TEXT, owner TEXT,
        PRIMARY KEY (consumer_id, session_id, turn_id)
      );
    `);
    db.prepare("INSERT INTO temp.vain_engine_events_v1 VALUES (?, ?, ?, 1, ?, ?)").run(...key, decoy.id, JSON.stringify(decoy));
    db.prepare("INSERT INTO temp.vain_engine_writers_v1 VALUES (?, ?, ?, ?)").run(...key, "temp-owner");
    const journal = createSqliteEngineJournal(db, consumer);
    assert.equal(await journal.readSession(sessionId, turnId), null);
    await journal.withTurn(ids, async () => {
      await journal.appendEvents(sessionId, turnId, [durable]);
      const peer = new DatabaseSync(file);
      try {
        const competing = createSqliteEngineJournal(peer, consumer);
        assert.deepEqual(await competing.readSession(sessionId, turnId), [durable]);
        await assert.rejects(competing.withTurn(ids, () => assert.fail("durable reservation shadowed")), /writer conflict/);
      } finally { peer.close(); }
    });
    assert.deepEqual(await journal.readSession(sessionId, turnId), [durable]);
    assert.deepEqual(db.prepare("SELECT event_id FROM temp.vain_engine_events_v1").all().map(row => row.event_id), [decoy.id]);
    assert.deepEqual(db.prepare("SELECT owner FROM temp.vain_engine_writers_v1").all().map(row => row.owner), ["temp-owner"]);
  } finally { db.close(); }

  const reopened = new DatabaseSync(file);
  try {
    const journal = createSqliteEngineJournal(reopened, consumer);
    await journal.withTurn(ids, async () => {
      assert.deepEqual(await journal.readSession(sessionId, turnId), [durable]);
    });
  } finally { reopened.close(); }
});

test("one driver per turn across SQLite connections and processes; other consumers are independent", async t => {
  const file = await databasePath(t);
  const db = new DatabaseSync(file);
  const otherDb = new DatabaseSync(file);
  const journal = createSqliteEngineJournal(db, consumer);
  const otherJournal = createSqliteEngineJournal(otherDb, consumer);
  const isolated = createSqliteEngineJournal(otherDb, "warehouse-b");
  let markStarted, unblock, active;
  const started = new Promise(resolve => { markStarted = resolve; });
  const gate = new Promise(resolve => { unblock = resolve; });
  try {
    const first = createEngine({ journal, async model() {
      markStarted();
      await gate;
      return { text: "A" };
    } });
    active = first.run({ ...ids, objective: "Check A" }).result;
    await Promise.race([started, active]);
    assert.equal(db.isTransaction, false);
    assert.equal((await otherJournal.readSession(sessionId, turnId))[0].type, "start");
    await assert.rejects(otherJournal.appendEvents(sessionId, turnId, [delta("unauthorized")]), /writer conflict/);
    await assert.rejects(createEngine({ journal: otherJournal, model: () => assert.fail("second driver") })
      .resume(ids).result, /writer conflict/);
    child(file, `
      await assert.rejects(createEngine({ journal, model: () => assert.fail("cross-process driver") })
        .resume(ids).result, /writer conflict/);
      db.close();
    `);
    const second = createEngine({ journal: isolated, model: () => ({ text: "B" }) });
    assert.equal(await second.result(ids), null);
    assert.equal((await second.run({ ...ids, objective: "Check B" }).result).answer, "B");
    unblock();
    assert.equal((await active).answer, "A");
    assert.equal((await second.result(ids)).answer, "B");
    const reopened = createEngine({ journal: otherJournal, model: () => assert.fail("settled turn") });
    assert.equal((await reopened.resume(ids).result).answer, "A");
  } finally {
    unblock();
    await active?.catch(() => undefined);
    otherDb.close();
    db.close();
  }
});

test("pending approval and verified settlement survive cold SQLite reopens", async t => {
  const file = await databasePath(t);
  const db = new DatabaseSync(file);
  let pending;
  try {
    const journal = createSqliteEngineJournal(db, consumer);
    const first = createEngine({ journal, model, tools: [tool(() => assert.fail("not yet approved"))],
      verify: () => assert.fail("not yet executed") });
    pending = await first.run({ ...ids, objective: "Restock with approval" }).result;
    assert.equal(pending.reason, "approval_required");
  } finally { db.close(); }

  const completed = JSON.parse(child(file, `
    ${toolProgram}
    let writes = 0, verifications = 0;
    const engine = createEngine({ journal, model, tools: [tool(() => ({ ok: ++writes === 1, order: "ORDER-1" }))],
      verify({ answer, events }) {
        verifications++;
        const receipt = events.find(event => event.type === "tool-result");
        return { ok: answer === "Stock replenished." && !!receipt &&
          JSON.parse(receipt.data.result).order === "ORDER-1", evidence: "ORDER-1" };
      },
    });
    const pending = await engine.result(ids);
    assert.equal(pending.approval.id, ${JSON.stringify(pending.approval.id)});
    const result = await engine.resume({ ...ids, approval: { id: pending.approval.id, decision: "allow" } }).result;
    assert.equal(result.status, "completed");
    assert.equal(writes, 1);
    assert.equal(verifications, 1);
    console.log(JSON.stringify(result));
    db.close();
  `));
  assert.deepEqual(completed.verification, { ok: true, evidence: "ORDER-1" });
  child(file, `
    const engine = createEngine({ journal, model: () => assert.fail("already settled"), verify: () => assert.fail("already verified") });
    assert.deepEqual(await engine.result(ids), ${JSON.stringify(completed)});
    assert.deepEqual(await engine.resume(ids).result, ${JSON.stringify(completed)});
    db.close();
  `);
});

test("an interrupted SQLite writer stays fenced; recovery never replays its unknown write", async t => {
  const file = await databasePath(t);
  child(file, `
    ${toolProgram}
    db.exec("CREATE TABLE inventory_orders (id INTEGER PRIMARY KEY)");
    const engine = createEngine({ journal, model, approve: () => "allow", tools: [tool(() => {
      db.exec("INSERT INTO inventory_orders DEFAULT VALUES");
      process.exit(73); // After the effect, before a result or writer release.
    })] });
    await engine.run({ ...ids, objective: "Restock then interrupt" }).result;
  `, 73);

  const db = new DatabaseSync(file);
  try {
    const journal = createSqliteEngineJournal(db, consumer);
    let inferred = 0, attemptedWrites = 0;
    const engine = createEngine({ journal, policy: () => "allow", tools: [
      tool(() => { attemptedWrites++; return { ok: true }; }),
      { ...tool(() => { attemptedWrites++; return { ok: true }; }), name: "another_write" },
    ], model({ messages }) {
      inferred++;
      const outcomes = messages.filter(message => message.role === "tool");
      return outcomes.length === 1 && outcomes[0].result.code === "outcome_unknown"
        ? { calls: [{ name: "another_write", input: {} }] } : { text: "Prior write is unconfirmed." };
    } });
    assert.equal(await engine.result(ids), null);
    await assert.rejects(engine.resume(ids).result, /writer conflict/);
    assert.equal(inferred, 0);
    const events = await journal.readSession(sessionId, turnId);
    assert.ok(events.some(event => event.type === "tool-intent"));
    assert.ok(!events.some(event => event.type === "tool-result"));

    // The writer process has exited. This is the documented offline maintenance step.
    const key = [consumer, sessionId, turnId];
    const { owner } = db.prepare(`SELECT owner FROM main.vain_engine_writers_v1
      WHERE consumer_id = ? AND session_id = ? AND turn_id = ?`).get(...key);
    assert.equal(Number(db.prepare(`DELETE FROM main.vain_engine_writers_v1
      WHERE consumer_id = ? AND session_id = ? AND turn_id = ? AND owner = ?`).run(...key, owner).changes), 1);

    const unknown = await engine.resume(ids).result;
    assert.equal(unknown.reason, "tool_outcome_unknown");
    assert.equal(unknown.unknownEffect.effect, "write");
    assert.equal(unknown.unknownEffect.tool, "restock");
    assert.equal(inferred, 0);
    const acknowledged = await engine.resume({ ...ids, acknowledgeUnknownEffect: unknown.unknownEffect.callId }).result;
    assert.equal(acknowledged.status, "blocked");
    assert.equal(acknowledged.resumable, false);
    assert.ok(inferred > 0);
    assert.equal(attemptedWrites, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM inventory_orders").get().count, 1);
  } finally { db.close(); }
});
