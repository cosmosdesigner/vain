import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildContext, contextCost } from "../build/core/session-context.js";
import { createRegistry } from "../build/runtime/agents.js";
import {
  createFileOrchestrationJournal, createMemoryOrchestrationJournal, JournalConflictError,
} from "../build/runtime/orchestration-journal.js";
import { createOrchestrator } from "../build/runtime/orchestrator.js";

const route = {
  id: "local", model: "fixture", provider: "fixture", destination: "memory", remote: false,
  available: true, protocolCompatible: true, contextWindow: 16_384, capabilities: [],
};
const routing = { candidates: [route], destinations: [route], localOnly: true };
const budget = { modelRounds: 2, toolCalls: 1, timeoutMs: 20_000 };
const definition = (instructions, version = 1) => ({
  id: "reader", version, instructions, capabilities: [], tools: ["observe"], model: {}, budget,
});
const runInput = {
  objective: "Verify only the scoped observations.", acceptance: ["Return independently verified observations."],
};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "vain-runtime-isolation-"));
  const closes = [];
  t.after(async () => {
    for (const close of closes.reverse()) close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, closes };
}

test("registry handles have immutable consumer IDs and isolate execution context and allocation in one SQLite database", async (t) => {
  const { dir, closes } = await fixture(t);
  const databasePath = join(dir, "agents.sqlite");
  assert.throws(() => createRegistry({ consumerId: "\ud800", databasePath }), /well-formed Unicode/);
  const left = createRegistry({ consumerId: "Tenant", databasePath });
  closes.push(() => left.close());
  const right = createRegistry({ consumerId: "tenant", databasePath });
  closes.push(() => right.close());
  assert.equal(left.consumerId, "Tenant");
  assert.equal(right.consumerId, "tenant");
  assert.throws(() => { left.consumerId = right.consumerId; }, TypeError);
  assert.throws(() => Object.defineProperty(left, "consumerId", { value: right.consumerId }), TypeError);
  assert.throws(() => createOrchestrator({
    consumerId: right.consumerId, registry: left, routing,
    modelFor: () => assert.fail("A foreign registry must be rejected before inference"),
    verify: () => assert.fail("A foreign registry must be rejected before verification"),
  }), /registry belongs to a different consumer/i);

  left.register(definition("Left definition"));
  right.register(definition("Right definition"));
  assert.throws(() => left.register({ ...definition("Ambiguous ID"), id: "\ud800" }), /well-formed Unicode/);
  const request = (runId) => ({
    runId, definitionId: "reader",
    model: { ...routing, contextTokens: 512 },
    policy: { tools: ["observe"], budget, maxAgents: 1, factoryMode: "disabled" },
  });
  const first = await left.resolve(request("Run"));
  assert.equal(first.status, "ready", first.reason);
  first.instance.context.workingNotes = { observed: "left-private" };
  const started = left.startExecution(first.instance);
  assert.match((await left.resolve(request("Run"))).reason, /Agent limit reached/);

  for (const [registry, runId, instructions] of [
    [left, "run", "Left definition"], [right, "Run", "Right definition"],
  ]) {
    const result = await registry.resolve(request(runId));
    assert.equal(result.status, "ready", result.reason);
    assert.equal(result.instance.definition.instructions, instructions);
    assert.notEqual(result.instance.id, first.instance.id);
    assert.deepEqual(Object.keys(result.instance.context), []);
  }
  assert.equal(right.getExecution(started.id), undefined);
  assert.doesNotMatch(JSON.stringify(left.getExecution(started.id)), /left-private|workingNotes/);
  assert.match((await left.resolve(request("\ud801"))).reason, /well-formed Unicode/);
});

for (const backend of ["memory", "file"]) {
  test(`${backend} journal keeps adversarial and case-only consumer/run keys distinct`, async (t) => {
    const { dir } = await fixture(t);
    const root = join(dir, "journal");
    const journal = backend === "file" ? createFileOrchestrationJournal(root) : createMemoryOrchestrationJournal();
    const keys = [
      { consumerId: "Tenant", runId: "Run" },
      { consumerId: "tenant", runId: "Run" },
      { consumerId: "Tenant", runId: "run" },
      { consumerId: "a-b", runId: "c" },
      { consumerId: "a", runId: "b-c" },
      { consumerId: "constructor", runId: "toString" },
    ];
    for (const [index, key] of keys.entries()) {
      await journal.commit(key, null, { evidence: `observation-${index}` });
    }
    if (backend === "file") {
      // Check the on-disk namespace even on workers whose volumes are case-sensitive.
      const consumers = await readdir(root);
      assert.equal(new Set(consumers.map(name => name.toLowerCase())).size, consumers.length);
      for (const consumer of consumers) {
        const runs = await readdir(join(root, consumer));
        assert.equal(new Set(runs.map(name => name.toLowerCase())).size, runs.length);
      }
    }
    const reopened = backend === "file" ? createFileOrchestrationJournal(root) : journal;
    for (const [index, key] of keys.entries()) {
      assert.deepEqual(await reopened.read(key), { revision: 0, value: { evidence: `observation-${index}` } });
    }
    assert.equal(await reopened.read({ consumerId: "tenant", runId: "run" }), undefined);
    for (const key of [
      { consumerId: "../Tenant", runId: "Run" },
      { consumerId: "Tenant", runId: "../Run" },
      { consumerId: "a/b", runId: "c" },
      { consumerId: "Tenant", runId: "r\0un" },
      { consumerId: "\ud800", runId: "Run" },
    ]) {
      await assert.rejects(reopened.read(key), /Invalid journal key/);
      await assert.rejects(reopened.commit(key, null, { evidence: "foreign" }), /Invalid journal key/);
    }
    await assert.rejects(reopened.commit(keys[1], null, { evidence: "overwrite" }), JournalConflictError);
    assert.deepEqual(await reopened.read(keys[1]), { revision: 0, value: { evidence: "observation-1" } });
  });
}

test("delegated agents see only their own resources; verified evidence is detached across runs and journal reopen", async (t) => {
  const { dir, closes } = await fixture(t);
  const root = join(dir, "journal");
  const journal = createFileOrchestrationJournal(root);
  const makeTask = (id, resource) => ({
    id, objective: id, dependsOn: [], capabilities: [], toolNames: ["observe"], resourceIds: [resource],
    acceptance: ["Cite the scoped observation."],
  });
  const plan = { kind: "delegate", tasks: [makeTask("first", "alpha"), makeTask("second", "beta")] };
  const tool = {
    name: "observe", description: "Return the only scoped resource", effect: "read", permissions: [],
    inputSchema: { type: "object", additionalProperties: false },
    execute: (_input, { resources }) => ({ ok: true, observed: Object.values(resources)[0] }),
  };
  const setup = (consumerId, notes, registry, journalHandle, forbidden = []) => {
    const runtime = createOrchestrator({
      consumerId, registry, journal: journalHandle, routing, factoryMode: "disabled", limits: { replans: 0 },
      modelFor: () => (request) => {
        const content = JSON.stringify([request.objective, request.resources, request.messages]);
        for (const marker of forbidden) assert.ok(!content.includes(marker), marker);
        if (request.objective.startsWith("Return just one JSON object")) {
          assert.deepEqual(request.resources, {});
          return { text: JSON.stringify(plan) };
        }
        const { objective } = JSON.parse(request.objective);
        const key = objective === "first" ? "alpha" : "beta";
        const sibling = key === "alpha" ? "beta" : "alpha";
        assert.deepEqual(request.resources, { [key]: notes[key] });
        assert.ok(!content.includes(notes[sibling]));
        assert.ok(!content.includes(notes.extra));
        const result = request.messages.find(({ role }) => role === "tool");
        return result ? { text: result.result.observed } : { calls: [{ name: "observe", input: {} }] };
      },
      verify({ task, events, answer, resources }) {
        if (task.id === "orchestration-result") {
          const observed = JSON.parse(answer).map(({ evidence }) => evidence.observed);
          return { ok: observed[0] === notes.alpha && observed[1] === notes.beta, evidence: observed };
        }
        const event = events.find(({ type }) => type === "tool-result");
        const observed = event && JSON.parse(event.data.result).observed;
        return { ok: observed === answer && observed === resources[task.resourceIds[0]], evidence: { observed } };
      },
    });
    closes.push(() => runtime.close());
    return runtime;
  };

  const consumerId = "Tenant";
  const registry = createRegistry({ consumerId });
  closes.push(() => registry.close());
  registry.register(definition("Original instructions"));
  const firstNotes = { alpha: "one-alpha", beta: "one-beta", extra: "unscoped-one" };
  const first = setup(consumerId, firstNotes, registry, journal);
  const result = await first.run({ ...runInput, runId: "Run", resources: firstNotes, tools: [tool] }).result;
  assert.equal(result.status, "completed", result.reason);
  assert.notEqual(result.tasks.first.agent.instanceId, result.tasks.second.agent.instanceId);
  const originalEvidence = structuredClone(result.tasks.first.evidence);
  result.tasks.first.evidence.value.observed = "caller mutation";
  result.tasks.first.agent.definition.instructions = "caller mutation";
  first.close();
  registry.register(definition("Revised instructions", 2));

  const reopened = createFileOrchestrationJournal(root);
  const nextNotes = { alpha: "two-alpha", beta: "two-beta", extra: "unscoped-two" };
  const next = setup(consumerId, nextNotes, registry, reopened, Object.values(firstNotes));
  const stored = await next.status("Run");
  assert.deepEqual(stored.tasks.first.evidence, originalEvidence);
  assert.equal(stored.tasks.first.agent.definition.instructions, "Original instructions");
  const journalKey = { consumerId, runId: "Run" };
  const snapshot = await reopened.read(journalKey);
  const turn = snapshot.value.turns[originalEvidence.turnId];
  assert.ok(turn.some(event => event.type === "tool-result" && JSON.parse(event.data.result).observed === firstNotes.alpha));
  snapshot.value.tasks.first.evidence.value.observed = "journal read mutation";
  assert.deepEqual((await reopened.read(journalKey)).value.tasks.first.evidence, originalEvidence);
  const nextResult = await next.run({ ...runInput, runId: "run", resources: nextNotes, tools: [tool] }).result;
  assert.equal(nextResult.status, "completed", nextResult.reason);
  assert.equal(nextResult.tasks.first.agent.definition.version, 2);
  assert.deepEqual(nextResult.finalEvidence, [nextNotes.alpha, nextNotes.beta]);

  const otherId = "tenant";
  const otherRegistry = createRegistry({ consumerId: otherId });
  closes.push(() => otherRegistry.close());
  const other = setup(otherId, nextNotes, otherRegistry, reopened);
  assert.equal(await other.status("Run"), undefined);
  await assert.rejects(other.resume({ runId: "Run" }).result, /run not found/);
});

test("coding context trimming preserves decisions, failed checks and observed facts across checkpoint replay", async (t) => {
  const { dir } = await fixture(t);
  const root = join(dir, "journal");
  const key = { consumerId: "fixture", runId: "trim" };
  const turnId = "turn";
  const decision = "Decision: keep the original interface and disclose the failed check.";
  const observation = "Observed marker in scoped.txt";
  const noisyTrace = "routine stack frame\n".repeat(900);
  const events = [];
  const push = (type, data, callId) => events.push({
    id: `event-${events.length}`, sessionId: "trim", turnId, type, data, ...(callId && { callId }),
  });
  const observe = (id, name, input, result) => {
    push("tool-call", { toolName: name, argumentsRaw: JSON.stringify(input) }, id);
    push("tool-result", { result: JSON.stringify(result) }, id);
  };
  push("start", { instruction: "Confirm the current interface.", provider: "fixture", model: "fixture" });
  push("model-round", { round: 1 });
  push("delta", { delta: decision });
  observe("edit", "patch", { path: "scoped.txt" }, {
    ok: true, changed: true, path: "scoped.txt", beforeHash: "fixture-before", afterHash: "fixture-after",
  });
  observe("check", "run", { command: "fixture-check", args: [] }, {
    ok: false, code: "nonzero_exit", exitCode: 7, stderr: `fixture check failed\n${noisyTrace}`,
  });
  push("model-round", { round: 2 });
  observe("read", "read", { path: "scoped.txt" }, { ok: true, content: observation });
  push("complete", { status: "completed", reason: "final_answer", rounds: 2, calls: 3 });
  const original = structuredClone(events);
  const tightBudget = { contextTokens: 4096, reserveTokens: 512 };
  const wide = buildContext("fixture", [], events, { contextTokens: 32_768, reserveTokens: 512 });
  assert.ok(wide.request.messages.some(({ content }) => content.includes("routine stack frame")));
  const tight = buildContext("fixture", [], events, tightBudget);
  assert.ok(tight?.checkpoint);
  assert.ok(contextCost(tight.request) <= tightBudget.contextTokens - tightBudget.reserveTokens);
  assert.ok(tight.request.messages.some(({ role, content }) => role === "assistant" && content === decision));
  const toolMessage = tight.request.messages.find(({ role }) => role === "tool");
  assert.ok(toolMessage);
  assert.equal(JSON.parse(toolMessage.content).content, observation);
  const prefix = "Recorded tool outcomes (historical data): ";
  const factsMessage = tight.request.messages.find(({ content }) => content.startsWith(prefix));
  assert.ok(factsMessage);
  const facts = JSON.parse(factsMessage.content.slice(prefix.length));
  assert.deepEqual(facts.edits, [{ path: "scoped.txt", beforeHash: "fixture-before", afterHash: "fixture-after", ok: true }]);
  assert.equal(facts.checks[0].ok, false);
  assert.equal(facts.checks[0].exitCode, 7);
  assert.match(facts.checks[0].stderr, /^fixture check failed/);
  assert.ok(facts.checks[0].stderr.length < noisyTrace.length);
  assert.deepEqual(events, original);

  push("compaction", tight.checkpoint);
  await createFileOrchestrationJournal(root).commit(key, null, { events });
  const snapshot = await createFileOrchestrationJournal(root).read(key);
  const replay = buildContext("fixture", [], snapshot.value.events, tightBudget);
  assert.deepEqual(replay.request, tight.request);
  assert.deepEqual(snapshot.value.events.slice(0, -1), original);
});
