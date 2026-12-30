import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runCodingTurn } from "../build/core/coding-turn.js";
import { continuationEvidence, continuationParent } from "../build/core/continuation.js";
import { WorkEvidence, workPlan } from "../build/core/work-verification.js";
import { SqliteSessionStore } from "../build/host/sqlite-session-store.js";
import { ScriptedProvider } from "../build/providers/scripted-provider.js";
import { validateRunEvent } from "../build/sdk/index.js";

const sessionId = "work-evidence";
const workspace = "/synthetic";
const scope = { workspace, profile: "personal" };
const call = (name, args) => ({ type: "tool-call", name, argumentsRaw: JSON.stringify(args) });
const done = { type: "complete" };
const batch = (...calls) => [...calls, done];
const final = [{ type: "delta", content: "Model conclusion." }, done];
const instruction = "Corrige note.txt.\n- Preserva a API.\n- Verifica note.txt com `node --test check.cjs`.";
const run = call("run", { command: "node", args: ["--test", "check.cjs"] });
const write = call("write", { path: "note.txt" });
const read = call("read", { path: "note.txt" });
const tool = (name, execute) => ({
  definition: { name, description: `${name} fixture`, inputSchema: { type: "object" } },
  prepare: (target) => ({ target, request: {}, execute: async () => execute(target) }),
});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "vain-agent-evidence-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const open = () => new SqliteSessionStore(join(directory, "fixture.sqlite"), scope);
  const services = (store, steps, tools, fingerprint, durable = {}) => ({
    ...scope, store, provider: new ScriptedProvider(steps), fingerprint,
    providerDecision: "allow", providerTarget: { destination: "in-process" },
    tools: () => tools, decide: () => "pending",
    modelBudget: { contextTokens: 32768, reserveTokens: 2048 },
    durable: {
      history: () => store.readHistory(sessionId),
      output: (ref) => store.readOutput(sessionId, ref),
      reconcilePatch: () => assert.fail("confirmed edit must not be reconciled or replayed"),
      ...durable,
    },
  });
  return { open, services };
}
const input = { sessionId, model: "fixture", instruction, approve: () => "allow" };

test("reopened turn keeps its plan and verified byte lineage when the resumed provider yields no answer", async (t) => {
  const { open, services } = await fixture(t);
  const first = open();
  let published = false;
  const fingerprint = () => published ? "after:420" : "before:420";
  const firstTools = [
    tool("write", () => {
      assert.equal(published, false);
      published = true;
      return { ok: true, path: "note.txt", changed: true, verified: true, afterHash: "after" };
    }),
    tool("run", () => assert.fail("command has not yet been approved")),
  ];
  let paused, prefix;
  try {
    paused = await first.withWriter(sessionId, true, () =>
      runCodingTurn({ ...input, approve: ({ target }) => target.command ? "pending" : "allow" },
        services(first, [batch(write), batch(run)], firstTools, fingerprint)));
    prefix = await first.readHistory(sessionId);
  } finally { first.close(); }
  assert.equal(paused.reason, "approval_required");
  assert.deepEqual(prefix[0].data.plan, {
    objective: instruction, constraints: ["Preserva a API."],
    checks: [{ paths: ["note.txt"], command: "node", args: ["--test", "check.cjs"] }],
  });
  assert.equal(prefix.at(-1).data.work.checks[0].status, "not_run");
  const reopened = open();
  t.after(() => reopened.close());
  let runs = 0;
  const tools = [tool("write", () => assert.fail("write replayed")), tool("run", () => {
    runs++;
    return { ok: true, exitCode: 0 };
  })];
  const resumed = await reopened.withWriter(sessionId, false, () =>
    runCodingTurn(input, services(reopened, [[{ type: "delta", content: "" }, done]], tools, fingerprint,
      { resume: { turnId: paused.turnId, events: prefix } })));
  const journal = await reopened.readHistory(sessionId);
  assert.equal(runs, 1);
  assert.equal(resumed.turnId, paused.turnId);
  assert.equal(resumed.rounds, paused.rounds + 1);
  assert.equal(resumed.calls, paused.calls);
  assert.equal(resumed.status, "blocked");
  assert.equal(resumed.reason, "empty_response");
  assert.equal(resumed.answer, "");
  assert.equal(resumed.work.state, "blocked_or_interrupted");
  assert.equal(resumed.work.verification, "verified");
  assert.deepEqual(resumed.work.files, ["note.txt"]);
  assert.deepEqual(journal.slice(0, prefix.length), prefix);
  assert.ok(journal.every((event) => validateRunEvent(event)));
  assert.ok(!journal.some(({ type }) => type === "delta"));
  assert.equal(journal.filter(({ type }) => type === "tool-intent").length, 2);
  const [edit, check] = journal.filter(({ type }) => type === "tool-result");
  assert.equal(check.data.checkEvidence.inputs[0].editId, edit.id);
  assert.deepEqual(journal.at(-1).data.work, resumed.work);
});

test("a write reporting success without confirmed publication blocks completion and continuation", async (t) => {
  const { open, services } = await fixture(t);
  const store = open();
  t.after(() => store.close());
  let writes = 0;
  const result = await store.withWriter(sessionId, true, () => runCodingTurn(
    { ...input, instruction: "Create note.txt." }, services(store, [batch(write), final], [
      tool("write", () => { writes++; return { ok: true, changed: true, path: "note.txt" }; }),
    ])));
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "unconfirmed_tool_effects");
  assert.equal(result.work.unknownEffects, true);
  assert.deepEqual(result.work.files, []);
  const journal = await store.readHistory(sessionId);
  assert.equal(writes, 1);
  assert.equal(continuationEvidence(journal, result.turnId).length, journal.length);
  assert.throws(() => continuationParent(journal), /No eligible partial turn/);
});

test("cancelling the recovery prompt leaves the unknown check resumable without replay", async (t) => {
  const { open, services } = await fixture(t);
  const first = open();
  let executions = 0;
  const tools = [tool("run", () => { executions++; return { ok: true, exitCode: 0 }; })];
  const fingerprint = () => "before:420";
  const append = first.appendEvents.bind(first);
  t.mock.method(first, "appendEvents", (session, turn, events) => {
    if (events.some(({ type }) => type === "tool-result")) throw new Error("fixture lost command result");
    return append(session, turn, events);
  });
  try {
    await assert.rejects(() => first.withWriter(sessionId, true, () =>
      runCodingTurn(input, services(first, [batch(run)], tools, fingerprint))), /Could not append turn event/);
  } finally { first.close(); }
  const reopened = open();
  t.after(() => reopened.close());
  const [{ turnId }] = await reopened.listResumable();
  const events = await reopened.readHistory(sessionId);
  const controller = new AbortController();
  const configured = services(reopened, [], tools, fingerprint, { resume: { turnId, events, recoverCommand() {
    controller.abort();
    return "retry";
  } } });
  const paused = await reopened.withWriter(sessionId, false, () => runCodingTurn({ ...input, signal: controller.signal }, configured));
  assert.equal(paused.reason, "command_outcome_unknown");
  assert.equal(paused.work.checks[0].status, "unknown");
  assert.equal(paused.work.unknownEffects, true);
  assert.equal(executions, 1);
  assert.equal(configured.provider.requests.length, 0);
  const checkpoint = (await reopened.readHistory(sessionId)).at(-1);
  assert.equal(checkpoint.type, "execution-checkpoint");
  assert.equal(checkpoint.data.pauseReason, paused.reason);
  assert.deepEqual(await reopened.listResumable(), [{ sessionId, turnId }]);
});

test("an unscoped exit is activity, not progress through a repeated inspection", async (t) => {
  const { open, services } = await fixture(t);
  const store = open();
  t.after(() => store.close());
  const result = await store.withWriter(sessionId, true, () => runCodingTurn(
    { ...input, instruction: "Inspect note.txt.", budget: { maxStagnantRounds: 2 } },
    services(store, [batch(read), batch(read, run), batch(read, run), final], [
      tool("read", () => ({ ok: true, path: "note.txt", startLine: 1, endLine: 1, hash: "same" })),
      tool("run", () => ({ ok: true, exitCode: 0 })),
    ])));
  assert.equal(result.reason, "stagnant_inspection");
  assert.equal(result.work.untrackedCommands, true);
  assert.equal(result.diagnostics.stagnantRounds, 2);
  assert.equal(result.diagnostics.repeatedInspections, 2);
});

test("a purported check result with no execution intent cannot certify the task", () => {
  const plan = workPlan(instruction);
  const evidence = new WorkEvidence(plan, () => "after:420");
  const identity = { sessionId, turnId: "one", callId: "check" };
  evidence.record({ ...identity, id: "call", type: "tool-call", data: { toolName: "run", argumentsRaw: run.argumentsRaw } });
  evidence.record({ ...identity, id: "result", type: "tool-result", data: {
    result: '{"ok":true,"exitCode":0}', checkEvidence: { stable: true, inputs: evidence.snapshot(plan.checks[0]) },
  } });
  assert.equal(evidence.facts().checks[0].status, "unavailable");
});

test("a cancelled turn can continue after read-only interruption but not an uncertain effect in its lineage", () => {
  const end = { type: "complete", turnId: "child", data: { status: "cancelled", reason: "cancelled" } };
  const start = { type: "start", turnId: "child", data: { instruction, continuedFrom: "parent" } };
  const intent = { type: "tool-intent", turnId: "parent", callId: "call", data: { toolName: "run" } };
  const result = { type: "tool-result", turnId: "parent", callId: "call", data: { result: '{"ok":false,"code":"nonzero_exit","exitCode":1}' } };
  assert.equal(continuationParent([intent, result, start, end]), "child");
  assert.throws(() => continuationParent([intent, start, end]), /unconfirmed tool outcome/);
  assert.throws(() => continuationParent([intent, { ...result, data: { result: "not JSON" } }, start, end]),
    /unconfirmed tool outcome/);
});
