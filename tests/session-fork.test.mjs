import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createCodingApplication } from "../build/host/coding-application.js";
import { ScriptedProvider } from "../build/providers/scripted-provider.js";

const model = "fixture";
const budget = { contextTokens: 16000, reserveTokens: 1000 };
const complete = { type: "complete" };
const reply = (content) => [{ type: "delta", content }, complete];
const call = (name, args) => [{ type: "tool-call", name, argumentsRaw: JSON.stringify(args), callId: "fixture-call" }, complete];
const input = (sessionId, instruction) => ({ sessionId, instruction, model });

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-fork-")));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { workspace, database: join(root, "sessions.sqlite") };
}

function open(paths, provider, profile = { kind: "local", approveWrites: true }) {
  return createCodingApplication({ ...paths, profile, provider, modelBudgets: { [model]: budget } });
}

function event(sessionId, turnId, type, data, callId) {
  return { id: randomUUID(), sessionId, turnId, type, data, callId };
}

async function seed(app, events, create = true) {
  const { sessionId, turnId } = events[0];
  await app.store.withWriter(sessionId, create, () => app.store.appendEvents(sessionId, turnId, events));
}

test("forks only the completed prefix, remaps output ownership, and survives reopen in the same scope", async (t) => {
  const paths = await fixture(t);
  const text = "durable fork payload\n".repeat(300);
  await writeFile(join(paths.workspace, "large.txt"), text);
  const provider = new ScriptedProvider([
    call("read", { path: "large.txt", startLine: 1, endLine: 300 }), reply("Recorded the inspection."),
    call("write", { path: "pending.txt", content: "must not be written" }),
  ]);
  const sourceId = "source";
  const app = await open(paths, provider);
  let branch, source, copy;
  try {
    const first = await app.runTurn(input(sourceId, "Read the sample."));
    assert.equal(first.status, "completed");
    const paused = await app.runTurn(input(sourceId, "Create the pending file."));
    assert.equal(paused.reason, "approval_required");
    source = await app.readHistory(sourceId);
    await assert.rejects(app.forkSession(sourceId, paused.turnId), /checkpoint not found/i);
    await assert.rejects(app.forkSession(sourceId, "absent-turn"), /checkpoint not found/i);
    branch = await app.forkSession(sourceId);
    assert.match(branch, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    assert.notEqual(branch, sourceId);
    copy = await app.readHistory(branch);
    const prefix = source.filter(({ turnId }) => turnId === first.turnId);
    assert.deepEqual(copy.map(({ type }) => type), prefix.map(({ type }) => type));
    assert.ok(copy.every(({ id, turnId, sessionId }) => sessionId === branch && turnId !== first.turnId &&
      !source.some((event) => event.id === id)));
    const oldResult = prefix.find(({ type }) => type === "tool-result");
    const newResult = copy.find(({ type }) => type === "tool-result");
    assert.notEqual(newResult.callId, oldResult.callId);
    assert.equal(newResult.data.outputRef.id, newResult.id);
    assert.equal(newResult.data.outputRef.bytes, oldResult.data.outputRef.bytes);
    const full = await app.readOutput(branch, newResult.id);
    assert.equal(full, await app.readOutput(sourceId, oldResult.id));
    assert.equal(JSON.parse(full).content, text);
    assert.equal(await app.readOutput(branch, oldResult.id), null);
    assert.equal(await app.readOutput(sourceId, newResult.id), null);
    await assert.rejects(app.resumeTurn({ sessionId: branch }), /No active turn/);
    assert.deepEqual(await app.listResumable(), [{ sessionId: sourceId, turnId: paused.turnId }]);
    assert.equal(provider.requests.length, 3);
    assert.equal(await readFile(join(paths.workspace, "large.txt"), "utf8"), text);
    await assert.rejects(readFile(join(paths.workspace, "pending.txt")), { code: "ENOENT" });
    assert.deepEqual(await app.readHistory(sourceId), source);
  } finally { app.close(); }

  const next = new ScriptedProvider([reply("Only on the branch.")]);
  const reopened = await open(paths, next);
  const foreign = await open(paths, new ScriptedProvider([]), { kind: "work" });
  const otherWorkspace = join(paths.workspace, "other");
  await mkdir(otherWorkspace);
  const other = await open({ ...paths, workspace: otherWorkspace }, new ScriptedProvider([]));
  t.after(() => { reopened.close(); foreign.close(); other.close(); });
  for (const app of [foreign, other]) {
    await assert.rejects(app.forkSession(sourceId), /not found in this workspace and profile/);
    assert.deepEqual(await app.readHistory(branch), []);
    assert.equal(await app.readOutput(branch, copy.find(({ type }) => type === "tool-result").id), null);
  }
  assert.deepEqual(await reopened.readHistory(branch), copy);
  const nextTurn = await reopened.runTurn(input(branch, "Explain the inspection."));
  assert.equal(nextTurn.status, "completed");
  assert.ok(next.requests[0].messages.some(({ content }) => content === "Read the sample."));
  assert.ok(!next.requests[0].messages.some(({ content }) => content === "Create the pending file."));
  const nextHistory = await reopened.readHistory(branch);
  assert.deepEqual(nextHistory.slice(0, copy.length), copy);
  assert.ok(nextHistory.slice(copy.length).every(({ turnId }) => turnId === nextTurn.turnId));
  assert.ok(!copy.some(({ turnId }) => turnId === nextTurn.turnId));
  assert.deepEqual(await reopened.readHistory(sourceId), source);
});

test("a terminal cancellation is forkable without reactivating old approvals", async (t) => {
  const paths = await fixture(t);
  const write = call("write", { path: "new.txt", content: "same proposed write" });
  const provider = new ScriptedProvider([write, write]);
  const app = await open(paths, provider);
  t.after(() => app.close());
  const controller = new AbortController();
  const sourceId = "cancelled";
  const cancelled = await app.runTurn({ ...input(sourceId, "Create the file."),
    signal: controller.signal, approve: () => { controller.abort(); return "allow"; } });
  assert.equal(cancelled.status, "cancelled");
  const source = await app.readHistory(sourceId);
  assert.ok(source.some(({ type }) => type === "approval"));
  const branch = await app.forkSession(sourceId, cancelled.turnId);
  const history = await app.readHistory(branch);
  for (const { callId, turnId, data } of history.filter(({ type }) => type === "approval")) {
    assert.equal(data.request.sessionId, branch);
    assert.equal(data.request.turnId, turnId);
    assert.equal(data.request.callId, callId);
    assert.notEqual(callId, "fixture-call");
  }
  await assert.rejects(app.resumeTurn({ sessionId: branch }), /No active turn/);
  let asked = 0;
  const paused = await app.continueTurn({ ...input(branch, "Continue the original request."), approve(request) {
    asked++;
    assert.equal(request.sessionId, branch);
    assert.notEqual(request.turnId, history.at(-1).turnId);
    return "pending";
  } }, { provider, budget }, history.at(-1).turnId);
  assert.equal(paused.reason, "approval_required");
  assert.equal(asked, 1);
  assert.equal((await app.readHistory(branch)).find(({ type, turnId }) => type === "start" && turnId === paused.turnId)
    .data.continuedFrom, history.at(-1).turnId);
  assert.deepEqual(await app.readHistory(sourceId), source);
  await assert.rejects(readFile(join(paths.workspace, "new.txt")), { code: "ENOENT" });
});

test("remaps compaction boundaries, summary turn keys, edit evidence, continuation and command output", async (t) => {
  const paths = await fixture(t);
  const provider = new ScriptedProvider([reply("Read the forked facts.")]);
  const app = await open(paths, provider);
  t.after(() => app.close());
  const sessionId = "compact";
  const first = "edit-turn", second = "check-turn";
  const start = { workspace: paths.workspace, profile: "local", provider: "scripted", model, instruction: "Review the edit." };
  const check = { command: "npm", args: ["test"], paths: ["file.txt"] };
  const edit = event(sessionId, first, "tool-result", { result: JSON.stringify({
    ok: true, verified: true, changed: true, path: "file.txt", afterHash: "fixture-hash",
  }) }, "same-call");
  const firstEnd = event(sessionId, first, "complete", { status: "cancelled", reason: "cancelled", rounds: 1, calls: 1 });
  await seed(app, [
    event(sessionId, first, "start", start),
    event(sessionId, first, "tool-call", { toolName: "patch", argumentsRaw: "{}" }, "same-call"),
    event(sessionId, first, "tool-intent", { toolName: "patch", target: { path: "file.txt" } }, "same-call"),
    edit, firstEnd,
  ]);
  const text = "fixture command output\n".repeat(300);
  const result = event(sessionId, second, "tool-result", { result: '{"ok":true,"exitCode":0,"signal":null}',
    checkEvidence: { stable: true, inputs: [{ path: "file.txt", fingerprint: "fixture-hash:420", editId: edit.id }] },
  }, "check-call");
  const output = event(sessionId, second, "tool-output", { text, channel: "stdout" }, "check-call");
  const facts = { replies: ["Compacted decision."], edits: [{ path: "file.txt", ok: true }], checks: [] };
  await seed(app, [
    event(sessionId, second, "start", { ...start, continuedFrom: first }),
    event(sessionId, second, "compaction", { through: firstEnd.id, summary: JSON.stringify({ turns: { [first]: facts } }) }),
    event(sessionId, second, "tool-call", { toolName: "run", argumentsRaw: '{"command":"npm","args":["test"]}' }, "check-call"),
    event(sessionId, second, "approval", { decision: "allow", request: {
      sessionId, turnId: second, callId: "check-call", capabilityType: "run", target: { command: "npm", args: ["test"] },
    } }, "check-call"),
    event(sessionId, second, "tool-intent", { toolName: "run", target: { command: "npm", args: ["test"] } }, "check-call"),
    output, result,
    event(sessionId, second, "complete", { status: "completed", reason: "final_answer", rounds: 1, calls: 1,
      work: { state: "changed_verified", verification: "verified", files: ["file.txt"],
        unknownEffects: false, untrackedCommands: false, checks: [{ check, status: "passed", callId: "check-call" }] } }),
  ], false);
  const branch = await app.forkSession(sessionId, second);
  const history = await app.readHistory(branch);
  const starts = history.filter(({ type }) => type === "start");
  assert.notEqual(starts[0].turnId, first);
  assert.notEqual(starts[1].turnId, second);
  assert.equal(starts[1].data.continuedFrom, starts[0].turnId);
  const compact = history.find(({ type }) => type === "compaction");
  assert.equal(compact.data.through, history.find(({ type }) => type === "complete").id);
  assert.deepEqual(JSON.parse(compact.data.summary).turns, { [starts[0].turnId]: facts });
  const results = history.filter(({ type }) => type === "tool-result");
  assert.equal(results[1].data.checkEvidence.inputs[0].editId, results[0].id);
  assert.equal(history.at(-1).data.work.checks[0].callId, results[1].callId);
  const approval = history.find(({ type }) => type === "approval");
  assert.equal(approval.data.decision, "allow");
  assert.deepEqual(approval.data.request, { sessionId: branch, turnId: starts[1].turnId, callId: results[1].callId,
    capabilityType: "run", target: { command: "npm", args: ["test"] } });
  const chunk = history.find(({ type }) => type === "tool-output");
  assert.equal(chunk.data.outputRef.id, chunk.id);
  assert.equal(await app.readOutput(branch, chunk.id), text);
  assert.equal(await app.readOutput(branch, output.id), null);
  assert.equal(app.readToolOutput(branch, starts[1].turnId, results[1].callId), text);
  const earlier = await app.forkSession(sessionId, first);
  const earlierHistory = await app.readHistory(earlier);
  assert.equal(earlierHistory.filter(({ type }) => type === "start").length, 1);
  assert.equal(earlierHistory.at(-1).data.status, "cancelled");
  assert.equal(provider.requests.length, 0);
  assert.equal((await app.runTurn(input(branch, "Summarize the result."))).status, "completed");
  assert.ok(provider.requests[0].messages.some(({ content }) => content === "Compacted decision."));
});

test("rejects invalid sources and checkpoints, busy writers, and unsafe or opaque effects atomically", async (t) => {
  const paths = await fixture(t);
  const provider = new ScriptedProvider([reply("A complete turn.")]);
  const app = await open(paths, provider);
  const peer = await open(paths, new ScriptedProvider([]));
  t.after(() => { app.close(); peer.close(); });
  await assert.rejects(app.forkSession("\0"), /Invalid session ID/);
  await assert.rejects(app.forkSession("missing"), /Session not found/);
  await assert.rejects(app.forkSession("source", " "), /Invalid fork checkpoint/);
  const empty = await app.createSession();
  await assert.rejects(app.forkSession(empty), /checkpoint not found/i);
  const orchestration = await app.createOrchestrationSession();
  await assert.rejects(app.forkSession(orchestration), /orchestration/i);
  const source = await app.runTurn(input("source", "Record a completed turn."));
  await peer.store.withWriter("source", false, async () => {
    await assert.rejects(app.forkSession("source", source.turnId), { name: "SessionBusyError" });
  });
  const db = new DatabaseSync(paths.database);
  t.after(() => db.close());
  db.exec(`CREATE TRIGGER reject_fork BEFORE INSERT ON events
    WHEN NEW.type = 'complete' BEGIN SELECT RAISE(FAIL, 'injected fork failure'); END`);
  const listing = await app.listSessions();
  const history = await app.readHistory("source");
  await assert.rejects(app.forkSession("source"), /injected fork failure/);
  assert.deepEqual(await app.listSessions(), listing);
  assert.deepEqual(await app.readHistory("source"), history);
  db.exec("DROP TRIGGER reject_fork");

  for (const [session, tool, result, failure] of [
    ["unconfirmed", "run", { ok: false, code: "outcome_unknown" }, /unconfirmed tool effect/],
    ["unfinished-intent", "write", undefined, /unconfirmed tool effect/],
    ["opaque-tool", "addon_effect", { ok: true }, /unconfirmed tool effect/],
    ["hidden-reference", "read", { ok: true, hidden: { event_id: history[0].id }, content: "x".repeat(6000) }, /unsupported session history/],
  ]) {
    const push = (type, data, id) => event(session, "turn", type, data, id);
    await seed(app, [
      push("start", { workspace: paths.workspace, profile: "local", provider: "scripted", model, instruction: "Fixture." }),
      push("tool-call", { toolName: tool, argumentsRaw: "{}" }, "call"),
      push("tool-intent", { toolName: tool, target: {} }, "call"),
      ...(result ? [push("tool-result", { result: JSON.stringify(result) }, "call")] : []),
      push("complete", { status: "cancelled", reason: "cancelled", rounds: 1, calls: 1 }),
    ]);
    const before = await app.listSessions();
    await assert.rejects(app.forkSession(session), failure);
    assert.deepEqual(await app.listSessions(), before);
  }
  const dangling = (type, data) => event("dangling", "turn", type, data);
  await seed(app, [
    dangling("start", { workspace: paths.workspace, profile: "local", provider: "scripted", model, instruction: "Fixture." }),
    dangling("compaction", { through: history[0].id, summary: '{"turns":{}}' }),
    dangling("complete", { status: "completed", reason: "final_answer", rounds: 1, calls: 0 }),
  ]);
  const before = await app.listSessions();
  await assert.rejects(app.forkSession("dangling"), /unsupported session history/);
  assert.deepEqual(await app.listSessions(), before);
  assert.equal(provider.requests.length, 1);
});
