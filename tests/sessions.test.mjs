import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { contextCost } from "../build/core/session-context.js";
import { ProviderHttpError } from "../build/core/provider-retry.js";
import { continuationObjective } from "../build/core/continuation.js";
import { createCodingApplication } from "../build/host/coding-application.js";
import { LlamaServerProvider } from "../build/providers/llama-server-provider.js";
import { OllamaProvider } from "../build/providers/ollama-provider.js";
import { ScriptedProvider } from "../build/providers/scripted-provider.js";
import { validateRunEvent } from "../build/sdk/index.js";

const worker = fileURLToPath(new URL("./fixtures/session-interruption.mjs", import.meta.url));
const instruction = "Make the synthetic edit and preserve my user note. Keep the work local.";
const original = "agent-before\nuser note\n";
const sha = (text) => createHash("sha256").update(text).digest("hex");
const complete = { type: "complete" };
const final = [{ type: "delta", content: "Recorded the actual outcome." }, complete];
const call = (name, args) => ({ type: "tool-call", name, argumentsRaw: JSON.stringify(args) });
const batch = (...calls) => [...calls, complete];
const commandArgs = { command: "node", args: ["-e", "require('node:fs').appendFileSync('effects.txt', 'once\\n')"] };
const resultOf = (events) => events.filter(({ type }) => type === "tool-result").map(({ data }) => JSON.parse(data.result));
const allow = () => "allow";

test("context overflow compacts once before retrying and does not replay inspections", async (t) => {
  const paths = await fixture(t);
  await writeFile(join(paths.workspace, "long.txt"), "synthetic repeated content\n".repeat(150));
  const provider = new ScriptedProvider([
    batch(call("read", { path: "long.txt" })),
    [{ type: "error", code: "context_length_exceeded", message: "Fixture overflow" }],
    final,
  ]);
  const app = await open(paths, provider);
  t.after(() => app.close());
  const result = await app.runTurn({ sessionId: "overflow", model: "fixture", instruction });
  assert.equal(result.status, "completed");
  assert.ok(contextCost(provider.requests[2]) < contextCost(provider.requests[1]));
  assert.ok(provider.requests[2].messages.some(({ content }) => content === instruction));
  const history = await app.readHistory("overflow");
  assert.equal(history.filter(({ type }) => type === "tool-intent").length, 1);
  assert.equal(history.filter(({ type }) => type === "compaction").length, 1);
});

for (const smallerContext of [false, true]) test(
  `context overflow recovery respects ${smallerContext ? "a smaller configured budget" : "the consumed retry"} after reopening`, async (t) => {
  const paths = await fixture(t);
  await writeFile(join(paths.workspace, "long.txt"), "synthetic repeated content\n".repeat(150));
  const overflow = { type: "error", code: "context_length_exceeded", message: "Fixture overflow" };
  const mock = new ScriptedProvider([batch(call("read", { path: "long.txt" })), [overflow], [overflow]]);
  const cloud = new OllamaProvider({ baseUrl: "https://example.invalid" });
  cloud.stream = mock.stream.bind(mock);
  const profile = { kind: "personal", allowRemoteInference: true };
  const first = await open(paths, cloud, profile);
  const input = { sessionId: "paused-overflow", model: "fixture", instruction };
  let approvals = 0;
  const paused = await first.runTurn({ ...input, approve: () => ++approvals < 3 ? "allow" : "pending" });
  assert.equal(paused.reason, "approval_required");
  assert.equal(mock.requests.length, 2);
  first.close();
  const second = await open(paths, cloud, profile, smallerContext
    ? { fixture: { contextTokens: 1500, reserveTokens: 1000 } } : undefined);
  t.after(() => second.close());
  const resumed = await second.resumeTurn({ sessionId: input.sessionId,
    approve: smallerContext ? () => assert.fail("oversized request must not reach approval") : allow });
  assert.equal(resumed.reason, "context_budget");
  assert.equal(mock.requests.length, smallerContext ? 2 : 3);
  assert.equal(resumed.turnId, paused.turnId);
});

test("compaction preserves distinct inspection failures through reopen and continuation", async (t) => {
  const paths = await fixture(t);
  await writeFile(join(paths.workspace, "first.bin"), Buffer.from([0]));
  await writeFile(join(paths.workspace, "second.bin"), Buffer.from([0]));
  await writeFile(join(paths.workspace, "long.txt"), "synthetic repeated content with extra padding here\n".repeat(190));
  const provider = new ScriptedProvider([
    batch(call("read", { path: "first.bin" }), call("read", { path: "second.bin" }), call("read", { path: "long.txt" })),
    [{ type: "error", code: "context_length_exceeded", message: "Fixture overflow" }],
    batch(call("read", { path: "note.txt" })),
    final,
  ]);
  const input = { sessionId: "compact-failures", model: "fixture", instruction };
  const first = await open(paths, provider);
  const parent = await first.runTurn({ ...input, budget: { modelRounds: 4 } });
  assert.equal(parent.reason, "model_round_budget");
  assert.ok((await first.readHistory(input.sessionId)).some(({ type }) => type === "compaction"));
  first.close();
  const nextProvider = new ScriptedProvider([final]);
  const second = await open(paths, nextProvider);
  t.after(() => second.close());
  await second.continueTurn({ ...input, instruction: "Continue the original objective." }, { provider: nextProvider }, parent.turnId);
  const recorded = nextProvider.requests[0].messages.find(({ content }) => content.startsWith("Recorded tool outcomes"));
  const payload = JSON.parse(recorded.content.slice(recorded.content.indexOf("{")));
  assert.deepEqual(payload.failures.map(({ path, code }) => [path, code]),
    [["first.bin", "binary_file"], ["second.bin", "binary_file"]]);
});

test("worker inspections publish in order before an edit and read its updated contents", async (t) => {
  const paths = await fixture(t);
  const provider = new ScriptedProvider([batch(
    call("search", { query: "agent-before" }), call("read", { path: "note.txt" }),
    call("patch", { path: "note.txt", expectedHash: sha(original), oldText: "agent-before", newText: "agent-after" }),
    call("read", { path: "note.txt" }),
  ), final]);
  const app = await open(paths, provider);
  t.after(() => app.close());
  const result = await app.runTurn({ sessionId: "workers", model: "fixture", instruction });
  assert.equal(result.status, "completed");
  const history = await app.readHistory("workers");
  const calls = history.filter(({ type }) => type === "tool-call");
  assert.deepEqual(history.filter(({ type }) => type === "tool-result").map(({ callId }) => callId),
    calls.map(({ callId }) => callId));
  const results = resultOf(history);
  assert.match(results[1].content, /agent-before/);
  assert.match(results[3].content, /agent-after/);
});

test("isolated, sequential and trailing inspections can be cancelled", async (t) => {
  const paths = await fixture(t);
  for (const [parallelReads, size] of [[4, 1], [1, 2], [4, 5]]) {
    const calls = Array.from({ length: size }, () => call("read", { path: "note.txt" }));
    const provider = new ScriptedProvider([batch(...calls), final]);
    const app = await open(paths, provider);
    try {
      const controller = new AbortController();
      let dispatched = 0;
      const result = await app.runTurn({ sessionId: `cancel-${parallelReads}-${size}`, model: "fixture", instruction,
        budget: { parallelReads }, signal: controller.signal,
        onEvent(event) {
          if (event.type === "tool-intent" && ++dispatched === size) setImmediate(() => controller.abort());
        },
      });
      assert.equal(result.status, "cancelled");
      assert.equal(dispatched, size);
      assert.equal(provider.requests.length, 1);
    } finally { app.close(); }
  }
});

test("a transient provider failure retries the same round without replaying a tool", async (t) => {
  const paths = await fixture(t);
  const requests = [];
  const provider = new class extends ScriptedProvider {
    async *stream(request, signal) {
      requests.push(structuredClone(request));
      if (requests.length === 2) throw new ProviderHttpError("fixture", 503, null);
      yield* super.stream(request, signal);
    }
  }([batch(call("read", { path: "note.txt" })), final]);
  const app = await open(paths, provider);
  t.after(() => app.close());
  const result = await app.runTurn({ sessionId: "retry", model: "fixture", instruction });
  assert.equal(result.status, "completed");
  assert.equal(result.rounds, 2);
  assert.deepEqual(requests[1], requests[2]);
  assert.equal((await app.readHistory("retry")).filter(({ type }) => type === "tool-intent").length, 1);
});

test("continuation creates a linked turn and leaves the parent journal immutable", async (t) => {
  const paths = await fixture(t);
  const provider = new ScriptedProvider([batch(call("read", { path: "note.txt" })), final, final]);
  const app = await open(paths, provider);
  t.after(() => app.close());
  const input = { sessionId: "continuation", model: "fixture", instruction };
  const parent = await app.runTurn({ ...input, budget: { modelRounds: 2 } });
  assert.equal(parent.reason, "model_round_budget");
  const before = await app.readHistory(input.sessionId);
  const next = await app.continueTurn({ ...input, instruction: "Continue the original objective." }, { provider }, parent.turnId);
  assert.equal(next.status, "completed");
  assert.notEqual(next.turnId, parent.turnId);
  const after = await app.readHistory(input.sessionId);
  assert.deepEqual(after.slice(0, before.length), before);
  assert.equal(after[before.length].data.continuedFrom, parent.turnId);
  assert.equal(continuationObjective(after, next.turnId), instruction);
  assert.equal(after.slice(before.length).some(({ type }) => type === "tool-intent"), false);
});

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-durable-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  await writeFile(join(workspace, "note.txt"), original);
  return { workspace, database: join(root, "sessions.sqlite") };
}

function open(paths, provider, profile = { kind: "personal" }, modelBudgets = { fixture: { contextTokens: 16000, reserveTokens: 1000 } }) {
  return createCodingApplication({ ...paths, provider, profile, modelBudgets });
}

function spawnFixture(t, paths, scenario, sessionId = "session") {
  const child = fork(worker, [scenario, paths.workspace, paths.database, sessionId], {
    stdio: ["ignore", "ignore", "pipe", "ipc"], execArgv: [],
  });
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { errors += chunk; });
  const end = once(child, "close").then(([code, signal]) => ({ code, signal, errors }));
  t.after(async () => { child.kill("SIGKILL"); await end; });
  return { child, end };
}

async function interrupt(t, paths, scenario) {
  const { end } = spawnFixture(t, paths, scenario);
  const { code, signal, errors } = await end;
  assert.equal(signal, "SIGKILL", errors);
  assert.equal(code, null);
}

test("restart before a call keeps its pending approval and reopens the same turn through the application API", { timeout: 10000 }, async (t) => {
  const paths = await fixture(t);
  await interrupt(t, paths, "before-call");
  const provider = new ScriptedProvider([final]);
  const app = await open(paths, provider);
  t.after(() => app.close());
  const [{ sessionId, turnId }] = await app.listResumable();
  const before = await app.readHistory(sessionId);
  const pending = before.find(({ type }) => type === "approval");
  assert.equal(pending.data.decision, "pending");
  assert.ok(!before.some(({ type }) => type === "tool-intent"));
  await assert.rejects(() => readFile(join(paths.workspace, "effects.txt")), { code: "ENOENT" });
  await assert.rejects(() => app.runTurn({ sessionId, model: "fixture", instruction }), /Resume the active turn/);
  const paused = await app.resumeTurn({ sessionId });
  assert.equal(paused.reason, "approval_required");
  assert.equal(provider.requests.length, 0);
  const resumed = await app.resumeTurn({ sessionId, approve(request) {
    assert.deepEqual(request.target, pending.data.request.target);
    assert.equal(request.callId, pending.callId);
    return "allow";
  } });
  assert.equal(resumed.turnId, turnId);
  assert.equal(resumed.status, "completed");
  assert.deepEqual(await app.listResumable(), []);
  const history = await app.readHistory(sessionId);
  assert.ok(history.every((event) => validateRunEvent(event)));
  assert.equal(history.filter(({ type, data }) => type === "approval" && data.decision === "pending").length, 1);
  assert.equal(await readFile(join(paths.workspace, "effects.txt"), "utf8"), "once\n");
  assert.equal(await readFile(join(paths.workspace, "note.txt"), "utf8"), original);
  t.diagnostic(`Recovered through listResumable/resumeTurn/readHistory: ${sessionId}, same turn=${resumed.turnId === turnId}, ${resumed.status}, ${history.length} events, one command effect.`);
});

test("restart after approval, before intent, consumes the persisted decision at most once", { timeout: 10000 }, async (t) => {
  const paths = await fixture(t);
  await interrupt(t, paths, "approved-before-call");
  const app = await open(paths, new ScriptedProvider([final]));
  t.after(() => app.close());
  const before = await app.readHistory("session");
  assert.ok(before.some(({ type, data }) => type === "approval" && data.decision === "allow"));
  assert.ok(!before.some(({ type }) => type === "tool-intent"));
  assert.equal((await app.resumeTurn({ sessionId: "session", approve: () => assert.fail("unchanged approval is durable") })).status, "completed");
  assert.equal(await readFile(join(paths.workspace, "effects.txt"), "utf8"), "once\n");
});

test("resume spends the remaining active budget, not the original budget or time away", async (t) => {
  const paths = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const advance = (ms) => { now += ms; t.mock.timers.tick(ms); };
  const provider = new ScriptedProvider([]);
  provider.stream = async function* () {
    advance(70);
    yield call("write", { path: "approved.txt", content: "documented edit\n" });
    yield complete;
  };
  const profile = { kind: "personal", approveWrites: true };
  const first = await open(paths, provider, profile);
  const paused = await first.runTurn({ sessionId: "budget", model: "fixture", instruction,
    budget: { maxActiveMs: 100 } });
  assert.equal(paused.reason, "approval_required");
  assert.equal((await first.readHistory("budget")).at(-1).diagnostics.activeMs, 70);
  first.close();
  advance(900);
  const next = new ScriptedProvider([]);
  next.stream = async function* () {
    advance(31);
    yield { type: "delta", content: "Too late" };
    yield complete;
  };
  const second = await open(paths, next, profile);
  t.after(() => second.close());
  const finished = await second.resumeTurn({ sessionId: "budget", approve: allow });
  assert.equal(finished.turnId, paused.turnId);
  assert.equal(finished.reason, "active_time_budget");
  assert.equal(finished.diagnostics.activeMs, 101);
  assert.equal(finished.diagnostics.durationMs, 101);
  assert.doesNotMatch(finished.answer, /Too late/);
  assert.match(finished.answer, /Verified file edits: 1/);
  assert.equal(await readFile(join(paths.workspace, "approved.txt"), "utf8"), "documented edit\n");
});

async function seedExhaustedCheckpoint(app, sessionId) {
  const events = await app.readHistory(sessionId);
  const { turnId, data } = events.find(({ type }) => type === "start");
  const saved = events.findLast(({ diagnostics }) => diagnostics).diagnostics;
  await app.store.withWriter(sessionId, false, () => app.store.appendEvents(sessionId, turnId, [{
    id: randomUUID(), sessionId, turnId, type: "execution-checkpoint",
    diagnostics: { ...saved, durationMs: data.budget.maxActiveMs, activeMs: data.budget.maxActiveMs },
  }]));
}

test("an exhausted resume neither starts unexecuted tools nor contacts the provider", async (t) => {
  const paths = await fixture(t);
  const provider = new ScriptedProvider([batch(call("write", { path: "not-executed.txt", content: "no" }))]);
  const app = await open(paths, provider, { kind: "personal", approveWrites: true });
  t.after(() => app.close());
  const paused = await app.runTurn({ sessionId: "exhausted", model: "fixture", instruction });
  assert.equal(paused.reason, "approval_required");
  await seedExhaustedCheckpoint(app, "exhausted");
  const finished = await app.resumeTurn({ sessionId: "exhausted", approve: () => assert.fail("must not request a new approval") });
  assert.equal(finished.reason, "active_time_budget");
  assert.equal(provider.requests.length, 1);
  assert.ok(!(await app.readHistory("exhausted")).some(({ type }) => type === "tool-intent"));
  await assert.rejects(() => readFile(join(paths.workspace, "not-executed.txt")), { code: "ENOENT" });
});

test("failed result journaling preserves an unknown command even on an exhausted resume", async (t) => {
  const paths = await fixture(t);
  const app = await open(paths, new ScriptedProvider([batch(call("run", commandArgs))]));
  t.after(() => app.close());
  const append = app.store.appendEvents.bind(app.store);
  const fault = t.mock.method(app.store, "appendEvents", (session, turn, events) => {
    if (events.some(({ type }) => type === "tool-result")) throw new Error("fixture post-execution store failure");
    return append(session, turn, events);
  });
  await assert.rejects(() => app.runTurn({ sessionId: "result-fault", model: "fixture", instruction, approve: allow }),
    /Could not append turn event/);
  fault.mock.restore();
  assert.equal(await readFile(join(paths.workspace, "effects.txt"), "utf8"), "once\n");
  assert.equal((await app.listResumable())[0].sessionId, "result-fault");
  assert.ok(!(await app.readHistory("result-fault")).some(({ type }) => type === "complete"));
  await seedExhaustedCheckpoint(app, "result-fault");
  const retry = await app.resumeTurn({ sessionId: "result-fault", recoverCommand: () => "retry" });
  assert.equal(retry.reason, "recovery_retry_budget");
  const skip = await app.resumeTurn({ sessionId: "result-fault", recoverCommand: () => "skip" });
  assert.equal(skip.reason, "active_time_budget");
  assert.deepEqual(resultOf(await app.readHistory("result-fault")).map(({ code }) => code), ["outcome_unknown"]);
  assert.equal(await readFile(join(paths.workspace, "effects.txt"), "utf8"), "once\n");
});

test("a failed in-flight checkpoint aborts inference without falsely completing the journal", async (t) => {
  const paths = await fixture(t);
  const provider = new ScriptedProvider([]);
  let transportSignal;
  provider.stream = async function* (_, signal) {
    transportSignal = signal;
    await new Promise(() => {}); // test both interruptibility and persisted state
  };
  const app = await open(paths, provider);
  t.after(() => app.close());
  const append = app.store.appendEvents.bind(app.store);
  t.mock.method(app.store, "appendEvents", (session, turn, events) => {
    if (events.some(({ type }) => type === "execution-checkpoint")) throw new Error("fixture checkpoint store failure");
    return append(session, turn, events);
  });
  await assert.rejects(() => app.runTurn({ sessionId: "checkpoint-fault", model: "fixture", instruction,
    budget: { providerIdleMs: 4000 } }), /Could not append turn event/);
  assert.equal(transportSignal.aborted, true);
  assert.equal((await app.listResumable())[0].sessionId, "checkpoint-fault");
  const history = await app.readHistory("checkpoint-fault");
  assert.equal(history.at(-1).type, "model-round");
  assert.ok(!history.some(({ type }) => type === "complete"));
});

test("a resumed turn keeps its inspection history and puts partial conclusions in follow-up context", async (t) => {
  const paths = await fixture(t);
  const read = batch(call("read", { path: "note.txt" }));
  const approvedProvider = new OllamaProvider({ baseUrl: "https://fixture.invalid" });
  const scripts = new ScriptedProvider([read, read, read]);
  approvedProvider.stream = scripts.stream.bind(scripts);
  const profile = { kind: "personal", allowRemoteInference: true };
  const app = await open(paths, approvedProvider, profile);
  const paused = await app.runTurn({ sessionId: "repeat", model: "fixture", instruction,
    budget: { maxStagnantRounds: 3 }, approve: () => scripts.requests.length < 3 ? "allow" : "pending" });
  assert.equal(paused.reason, "approval_required");
  assert.equal(paused.diagnostics.stagnantRounds, 2);
  app.close();

  const followup = new ScriptedProvider([read, [{ type: "delta", content: "Partial: inspected note.txt." }, complete], final]);
  const next = new OllamaProvider({ baseUrl: "https://fixture.invalid" });
  next.stream = followup.stream.bind(followup);
  const reopened = await open(paths, next, profile);
  t.after(() => reopened.close());
  const partial = await reopened.resumeTurn({ sessionId: "repeat", approve: allow });
  assert.equal(partial.reason, "stagnant_inspection");
  assert.equal(partial.diagnostics.repeatedInspections, 3);
  assert.deepEqual(followup.requests[1].tools, []);
  await reopened.runTurn({ sessionId: "repeat", model: "fixture", instruction: "Explain the prior work", approve: allow });
  assert.ok(followup.requests[2].messages.some(({ role, content }) =>
    role === "assistant" && content.includes("Partial: inspected note.txt.") && content.includes("Turn incomplete")));
});

for (const [scenario, expected, actual] of [
  ["during-write", "patch_not_applied", original],
  ["during-write-conflict", "patch_conflict", original + "late user edit\n"],
  ["after-rename", undefined, "agent-after\nuser note\n"],
  ["create-linked", undefined, "created once\n"],
]) {
  test(`patch reconciliation: ${scenario}`, { timeout: 10000 }, async (t) => {
    const paths = await fixture(t);
    await interrupt(t, paths, scenario === "during-write-conflict" ? "during-write" : scenario);
    const path = join(paths.workspace, scenario === "create-linked" ? "created.txt" : "note.txt");
    if (scenario === "during-write-conflict") await writeFile(path, actual);
    assert.equal(await readFile(path, "utf8"), actual);
    const provider = new ScriptedProvider([final]);
    const app = await open(paths, provider);
    t.after(() => app.close());
    const [{ turnId }] = await app.listResumable();
    const outcome = await app.resumeTurn({ sessionId: "session" });
    assert.equal(outcome.turnId, turnId);
    const history = await app.readHistory("session");
    const intents = history.filter(({ type }) => type === "tool-intent");
    assert.equal(intents.length, 1);
    const plan = intents[0].data.intent.patch;
    assert.equal(plan.beforeHash, scenario === "create-linked" ? null : sha(original));
    assert.equal(plan.afterHash, sha(scenario === "create-linked" ? actual : "agent-after\nuser note\n"));
    const [result] = resultOf(history);
    assert.equal(result.code, expected);
    assert.equal(result.ok, !expected);
    if (!expected) assert.ok(result.reconciled && result.diff.after);
    assert.equal(await readFile(path, "utf8"), actual);
    assert.equal(outcome.status, expected ? "blocked" : "completed");
  });
}

test("successful command lost before journaling remains unknown until an explicit decision; skip cannot replay it", { timeout: 10000 }, async (t) => {
  const paths = await fixture(t);
  await interrupt(t, paths, "after-command");
  const provider = new ScriptedProvider([batch(call("run", commandArgs)), final]);
  const app = await open(paths, provider);
  t.after(() => app.close());
  const status = await app.resumeTurn({ sessionId: "session", approve: () => assert.fail("not an ordinary approval") });
  assert.equal(status.reason, "command_outcome_unknown");
  assert.equal(status.recovery.callId, "original-call");
  assert.equal(status.recovery.target.command, "node");
  assert.equal(provider.requests.length, 0);
  assert.equal(await readFile(join(paths.workspace, "effects.txt"), "utf8"), "once\n");
  assert.ok((await app.readHistory("session")).some(({ type, data }) => type === "recovery" && data.resolution === "outcome_unknown"));
  await app.resumeTurn({ sessionId: "session", recoverCommand: () => "skip",
    approve: () => assert.fail("the identical command must not be offered for replay") });
  const history = await app.readHistory("session");
  assert.deepEqual(resultOf(history).map(({ code }) => code), ["outcome_unknown", "recovery_skip"]);
  assert.equal(history.filter(({ type }) => type === "tool-intent").length, 1);
  assert.equal(await readFile(join(paths.workspace, "effects.txt"), "utf8"), "once\n");
});

test("an explicit retry gets a fresh call and separate approval; unknown never masquerades as success", { timeout: 10000 }, async (t) => {
  const paths = await fixture(t);
  await interrupt(t, paths, "after-command");
  const app = await open(paths, new ScriptedProvider([final]));
  t.after(() => app.close());
  const paused = await app.resumeTurn({ sessionId: "session", recoverCommand: () => "retry" });
  assert.equal(paused.reason, "approval_required");
  const resumed = await app.resumeTurn({ sessionId: "session", approve({ callId }) {
    assert.notEqual(callId, "original-call");
    return "allow";
  } });
  const history = await app.readHistory("session");
  assert.equal(resultOf(history)[0].exitCode, null);
  assert.equal(resultOf(history)[1].exitCode, 0);
  assert.equal(resumed.status, "completed");
  assert.equal(await readFile(join(paths.workspace, "effects.txt"), "utf8"), "once\nonce\n");
});

test("a retry stays before later dependent calls even after pausing and reopening again", { timeout: 10000 }, async (t) => {
  const paths = await fixture(t);
  await interrupt(t, paths, "after-command-batch");
  const first = await open(paths, new ScriptedProvider([]));
  const paused = await first.resumeTurn({ sessionId: "session", recoverCommand: () => "retry" });
  assert.equal(paused.reason, "approval_required");
  const prior = await first.readHistory("session");
  first.close();
  const retryId = prior.find(({ type, data }) => type === "recovery" && data.resolution === "retry").data.retryCallId;
  assert.equal(prior.findLast(({ type }) => type !== "execution-checkpoint").callId, retryId);
  await assert.rejects(() => readFile(join(paths.workspace, "dependent.txt")), { code: "ENOENT" });
  const provider = new ScriptedProvider([final]);
  const app = await open(paths, provider);
  t.after(() => app.close());
  const approvals = [];
  const finished = await app.resumeTurn({ sessionId: "session", approve({ callId }) { approvals.push(callId); return "allow"; } });
  assert.deepEqual(approvals, [retryId, "dependent-call"]);
  assert.equal(finished.status, "completed");
  assert.equal(await readFile(join(paths.workspace, "dependent.txt"), "utf8"), "once\nonce\n");
  const [request] = provider.requests;
  assertPaired(request);
  const results = request.messages.filter(({ role }) => role === "tool").map(({ content }) => JSON.parse(content));
  assert.deepEqual(results.map(({ exitCode }) => exitCode), [null, 0, 0]);
  assert.match(results[2].args[1], /dependent\.txt/);
});

test("concurrent processes reject a second writer to the same session while another session can progress", { timeout: 10000 }, async (t) => {
  const paths = await fixture(t);
  const { child, end } = spawnFixture(t, paths, "hold-writer");
  const [message] = await once(child, "message");
  assert.equal(message, "locked");
  const app = await open(paths, new ScriptedProvider([final, final]));
  t.after(() => app.close());
  assert.equal((await app.listResumable())[0].sessionId, "session");
  await assert.rejects(() => app.resumeTurn({ sessionId: "session" }), { name: "SessionBusyError" });
  const other = await app.createSession();
  assert.equal((await app.runTurn({ sessionId: other, model: "fixture", instruction })).status, "completed");
  child.send("release");
  const { code, errors } = await end;
  assert.equal(code, 0, errors);
  assert.deepEqual(await app.listResumable(), []);
  assert.equal((await app.runTurn({ sessionId: "session", model: "fixture", instruction })).status, "completed");
});

test("migrates the v1 fixture in place and resumes without changing existing IDs", async (t) => {
  const paths = await fixture(t);
  await writeFile(paths.database, "", { mode: 0o600 });
  const v1 = new DatabaseSync(paths.database);
  v1.exec(await readFile(new URL("./fixtures/session-v1.sql", import.meta.url), "utf8"));
  v1.prepare("INSERT INTO sessions VALUES (?, 'personal', 'legacy')").run(paths.workspace);
  v1.prepare("INSERT INTO turns VALUES (1, ?, 'personal', 'legacy', 'old-turn')").run(paths.workspace);
  const start = { id: "original-event", type: "start", sessionId: "legacy", turnId: "old-turn",
    data: { workspace: paths.workspace, profile: "personal", provider: "scripted", model: "fixture", instruction } };
  v1.prepare("INSERT INTO events VALUES (1, 1, ?, ?, ?)").run(start.id, start.type, JSON.stringify(start));
  v1.close();
  const provider = new ScriptedProvider([final]);
  const app = await open(paths, provider);
  t.after(() => app.close());
  assert.deepEqual(await app.listResumable(), [{ sessionId: "legacy", turnId: "old-turn" }]);
  assert.equal((await app.resumeTurn({ sessionId: "legacy" })).turnId, "old-turn");
  assert.deepEqual((await app.readHistory("legacy"))[0], start);
  const migrated = new DatabaseSync(paths.database, { readOnly: true });
  assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 2);
  migrated.close();
});

test("a failed SQLite write midway through a tool-call batch rolls it back atomically", async (t) => {
  const paths = await fixture(t);
  const twoCalls = batch(
    { ...call("read", { path: "note.txt" }), callId: "first" },
    { ...call("read", { path: "note.txt" }), callId: "second" },
  );
  const app = await open(paths, new ScriptedProvider([twoCalls, twoCalls, final]));
  t.after(() => app.close());
  const fixtureDb = new DatabaseSync(paths.database);
  t.after(() => fixtureDb.close());
  fixtureDb.exec(`
    CREATE TRIGGER interrupt_second BEFORE INSERT ON events
      WHEN NEW.type = 'tool-call' AND json_extract(NEW.body, '$.callId') = 'second'
      BEGIN SELECT RAISE(FAIL, 'injected SQLite write failure'); END;
  `);
  await assert.rejects(() => app.runTurn({ sessionId: "session", model: "fixture", instruction }), /Could not append turn event/);
  assert.ok((await app.readHistory("session")).every(({ type }) => !["tool-call", "tool-intent", "complete"].includes(type)));
  fixtureDb.exec("DROP TRIGGER interrupt_second");
  assert.equal((await app.resumeTurn({ sessionId: "session" })).status, "completed");
  assert.equal(resultOf(await app.readHistory("session")).length, 2);
});

test("large outputs are inspectable by reference only in their session scope", async (t) => {
  const paths = await fixture(t);
  const payload = "keep this output\n".repeat(400);
  await writeFile(join(paths.workspace, "large.txt"), payload);
  const app = await open(paths, new ScriptedProvider([batch(call("read", { path: "large.txt", endLine: 400 })), final]));
  const work = await open(paths, new ScriptedProvider([final]), { kind: "work" });
  t.after(() => { app.close(); work.close(); });
  await app.runTurn({ sessionId: "shared", model: "fixture", instruction });
  const result = (await app.readHistory("shared")).find(({ type }) => type === "tool-result");
  const { outputRef } = result.data;
  assert.ok(outputRef.bytes > 4096);
  assert.ok(JSON.parse(result.data.result).abridged);
  assert.equal(JSON.parse(await app.readOutput("shared", outputRef.id)).content, payload);
  assert.equal(await app.readOutput("some-other-session", outputRef.id), null);
  assert.equal(await work.readOutput("shared", outputRef.id), null);
  assert.deepEqual(await work.listSessions(), []);
  await work.runTurn({ sessionId: "shared", model: "fixture", instruction: "Separate work session." });
  assert.equal((await work.readHistory("shared"))[0].data.instruction, "Separate work session.");
  assert.equal((await app.readHistory("shared"))[0].data.instruction, instruction);
});

function assertPaired(request) {
  const calls = request.messages.filter(({ role, toolCallId }) => role === "assistant" && toolCallId);
  const results = request.messages.filter(({ role }) => role === "tool");
  assert.deepEqual(calls.map(({ toolCallId }) => toolCallId), results.map(({ toolCallId }) => toolCallId));
  assert.equal(new Set(calls.map(({ toolCallId }) => toolCallId)).size, calls.length);
}

test("portable context keeps user instructions and assistant answers in chronological order across turns", async (t) => {
  const paths = await fixture(t);
  const reply = (content) => [{ type: "delta", content }, complete];
  const provider = new ScriptedProvider([reply("answer 1"), reply("answer 2"), final]);
  const app = await open(paths, provider);
  t.after(() => app.close());
  for (let n = 1; n <= 3; n++) {
    await app.runTurn({ sessionId: "session", model: "fixture", instruction: `task ${n}` });
  }
  assert.deepEqual(provider.requests[2].messages.slice(1).map(({ role, content }) => [role, content]), [
    ["user", "task 1"], ["assistant", "answer 1"], ["user", "task 2"], ["assistant", "answer 2"], ["user", "task 3"],
  ]);
});

test("compaction near the destination limit preserves task, edit and failed verification across reopen and handoff", async (t) => {
  const paths = await fixture(t);
  const decision = "Decision: retain the user note verbatim and leave failed checks visible.";
  await writeFile(join(paths.workspace, "details.txt"), "routine detail\n".repeat(240));
  const patch = call("patch", { path: "note.txt", expectedHash: sha(original), oldText: "agent-before", newText: "agent-after" });
  const fail = call("run", { command: "node", args: ["-e", "console.error('fixture check failed'); process.exitCode = 7"] });
  const reads = Array.from({ length: 4 }, () => batch(call("read", { path: "details.txt", endLine: 240 })));
  const provider = new ScriptedProvider([[{ type: "delta", content: decision }, ...batch(patch, fail)],
    ...reads, batch(call("read", { path: "note.txt" })), final]);
  const budget = { contextTokens: 7800, reserveTokens: 700 };
  const app = await open(paths, provider, undefined, { fixture: budget });
  const source = await app.runTurn({ sessionId: "session", model: "fixture", instruction, approve: allow });
  const history = await app.readHistory("session");
  app.close();
  assert.equal(source.reason, "unresolved_tool_failures");
  const compaction = history.find(({ type, data }) => type === "compaction" && data.summary.includes("fixture check failed"));
  assert.ok(compaction);
  assert.ok(compaction.data.summary.includes(decision));
  assert.ok(history.some(({ id }) => id === compaction.data.through));
  assert.ok(history.some(({ type, data }) => type === "tool-result" && data.result.includes("agent-after")));
  for (const request of provider.requests) {
    assert.ok(contextCost(request) <= budget.contextTokens - budget.reserveTokens);
    assertPaired(request);
  }
  const local = new LlamaServerProvider({ baseUrl: "http://127.0.0.1:9931" });
  const stream = local.stream.bind(local);
  let request, outbound;
  local.stream = (input, signal) => {
    request = input;
    return stream(input, signal, async (_url, init) => {
      outbound = JSON.parse(init.body);
      return new Response('data: {"choices":[{"delta":{"content":"Recorded the actual outcome."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n');
    });
  };
  const destinationBudget = { contextTokens: 6000, reserveTokens: 700 };
  const dest = await open(paths, local, undefined, { fixture: destinationBudget });
  t.after(() => dest.close());
  await assert.rejects(() => dest.runTurn({ sessionId: "session", model: "fixture", instruction }), /Use handoff/);
  const handedOff = await dest.handoff({ sessionId: "session", model: "fixture", instruction: "Continue the verification." });
  assert.equal(handedOff.status, "completed");
  assert.ok(contextCost(request) <= destinationBudget.contextTokens - destinationBudget.reserveTokens);
  assertPaired(request);
  const toolIds = outbound.messages.flatMap(({ tool_calls }) => tool_calls?.map(({ id }) => id) ?? []);
  assert.ok(toolIds.length > 0);
  assert.deepEqual(toolIds, outbound.messages.filter(({ role }) => role === "tool").map(({ tool_call_id }) => tool_call_id));
  const wire = JSON.stringify(request.messages);
  for (const text of [instruction, decision, "Continue the verification.", "Portable handoff", "note.txt", "fixture check failed", sha(original)]) {
    assert.ok(wire.includes(text), text);
  }
  assert.deepEqual(await dest.store.readSession("session", source.turnId), history);
});

test("handoff filters by profile and destination budget before emitting context", async (t) => {
  const paths = await fixture(t);
  const work = await open(paths, new ScriptedProvider([final]), { kind: "work" });
  await work.runTurn({ sessionId: "session", model: "fixture", instruction });
  work.close();
  const cloud = new OllamaProvider({ baseUrl: "https://example.invalid" });
  cloud.stream = () => assert.fail("denied or oversized context must not reach the provider");
  const denied = await open(paths, cloud, { kind: "work" });
  const personal = await open(paths, new ScriptedProvider([final]), { kind: "personal", allowRemoteInference: true });
  t.after(() => { denied.close(); personal.close(); });
  const blocked = await denied.handoff({ sessionId: "session", model: "fixture", instruction: "Continue",
    approve: () => assert.fail("work policy cannot be overridden by consent") });
  assert.equal(blocked.reason, "provider_denied");
  const small = await open(paths, cloud, { kind: "personal", allowRemoteInference: true },
    { fixture: { contextTokens: 1200, reserveTokens: 500 } });
  t.after(() => small.close());
  await assert.rejects(() => small.handoff({ sessionId: "session", model: "fixture", instruction }), /Session not found/);
  await personal.runTurn({ sessionId: "session", model: "fixture", instruction });
  const limited = await small.handoff({ sessionId: "session", model: "fixture", instruction,
    approve: () => assert.fail("do not ask to approve context that cannot fit") });
  assert.equal(limited.reason, "context_budget");
  const remote = await open(paths, cloud, { kind: "personal", allowRemoteInference: true });
  t.after(() => remote.close());
  const consent = await remote.handoff({ sessionId: "session", model: "fixture", instruction: "Continue",
    approve({ preview, target }) {
      assert.equal(target.destination, "https://example.invalid");
      assert.ok(preview.messages.some(({ content }) => content === instruction));
      return "deny";
    } });
  assert.equal(consent.reason, "provider_denied");
});
