import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  createFileOrchestrationJournal, createMemoryOrchestrationJournal, createOrchestrator, validatePlanningDecision,
} from "../build/runtime/orchestrator.js";
import { createRegistry } from "../build/runtime/agents.js";

const local = { id: "local", model: "scripted", provider: "fixture", destination: "memory",
  remote: false, available: true, protocolCompatible: true, contextWindow: 65_536, capabilities: ["extract", "report"] };
const routing = { candidates: [local], destinations: [local], localOnly: true };
const task = (id, fields = {}) => ({ id, objective: id, dependsOn: [], capabilities: [], toolNames: [],
  resourceIds: [], acceptance: ["Prove the result."], ...fields });
const setup = (model, options = {}) => createOrchestrator({
  consumerId: "test-consumer", routing, modelFor: () => model,
  verify: ({ answer }) => ({ ok: answer === "done", evidence: { observed: "fixture" } }),
  ...options,
});
const request = { objective: "Produce a verified result.", acceptance: ["Prove the result."] };
const check = result => assert.equal(result.status, "completed", result.reason);
const modelPlan = request => request.objective.startsWith("Return just one JSON object");
const modelProposal = request => request.objective.startsWith("Return just a JSON object with instructions");
const pendingWrite = {
  name: "publish", description: "Publish a synthetic record",
  permissions: ["publish"], effect: "write", inputSchema: { type: "object", additionalProperties: false },
};

test("validates the whole DAG before execution, including cycles, missing edges and excess authority", () => {
  const constraints = { maxTasks: 3, toolNames: ["scan"], resourceIds: ["doc"] };
  assert.throws(() => validatePlanningDecision({ kind: "delegate", tasks: [
    task("a", { dependsOn: ["b"] }), task("b", { dependsOn: ["a"] }),
  ] }, constraints), /Cyclic/);
  assert.throws(() => validatePlanningDecision({ kind: "delegate", tasks: [
    task("a", { dependsOn: ["missing"] }),
  ] }, constraints), /Missing/);
  assert.throws(() => validatePlanningDecision({ kind: "direct", tasks: [task("a", { toolNames: ["publish"] })] }, constraints), /tool outside/);
  assert.throws(() => validatePlanningDecision({ kind: "direct", tasks: [task("a", { resourceIds: ["private"] })] }, constraints), /resource outside/);
});

test("an injected agent registry cannot cross consumer boundaries", () => {
  const registry = createRegistry({ consumerId: "another-consumer" });
  try {
    assert.throws(() => setup(() => assert.fail("Unexpected inference"), { registry }), /different consumer/);
  } finally { registry.close(); }
});

test("documents in memory: a consumer supplies no team, delegates a DAG and independently verifies citations", async t => {
  const note = "The maintenance window opens Thursday at 09:00 UTC.";
  const citation = { document: "notes", text: "Thursday at 09:00 UTC" };
  const report = `Maintenance: ${citation.text} [notes].`;
  const plan = { kind: "delegate", tasks: [
    task("compose", { dependsOn: ["extract"], capabilities: ["report"] }),
    task("extract", { capabilities: ["extract"], toolNames: ["read_doc"], resourceIds: ["notes"] }),
  ] };
  const registry = createRegistry({ consumerId: "test-consumer" });
  const seen = [];
  let proposals = 0;
  const model = req => {
    if (modelPlan(req)) {
      assert.deepEqual(req.resources, {});
      assert.ok(!req.objective.includes(note));
      return { text: JSON.stringify(plan), usage: { input: 20, output: 10 } };
    }
    if (modelProposal(req)) {
      proposals++;
      const { capabilities, tools } = JSON.parse(req.objective.split("\n\n").at(-1));
      return { text: JSON.stringify({ instructions: "Only cite observed evidence.", capabilities, tools,
        model: {}, budget: { modelRounds: 2, toolCalls: 1, timeoutMs: 10_000 } }) };
    }
    const { objective } = JSON.parse(req.objective);
    const direct = objective === request.objective;
    if (!direct) seen.push(objective);
    if (direct || objective === "extract") {
      assert.deepEqual(req.resources, { notes: note });
      const observation = req.messages.find(message => message.role === "tool");
      return observation ? { text: direct ? report : `${citation.text} [notes]` } : { calls: [{ name: "read_doc", input: {} }] };
    }
    assert.equal(objective, "compose");
    assert.deepEqual(Object.keys(req.resources), ["dependencyEvidence"]);
    assert.deepEqual(req.resources.dependencyEvidence.map(item => item.value), [citation]);
    assert.deepEqual(req.tools, []);
    assert.ok(!JSON.stringify(req.messages).includes(note));
    return { text: report };
  };
  const runtime = setup(model, {
    registry, factoryMode: "automatic",
    verify({ task, answer, events }) {
      const cites = answer.includes(citation.text) && answer.includes("[notes]");
      if (task.id === "direct" || task.id === "extract") {
        return { ok: cites && events.some(event => {
          if (event.type !== "tool-result" || event.data?.target?.tool !== "read_doc") return false;
          const observed = JSON.parse(event.data.result);
          return observed.ok === true && observed.text === note;
        }), evidence: citation };
      }
      if (task.id === "orchestration-result") {
        const report = JSON.parse(answer).find(row => row.taskId === "compose");
        return { ok: !!report && report.answer.includes("[notes]") && report.evidence.text === citation.text,
          evidence: report?.answer };
      }
      return { ok: cites, evidence: citation };
    },
  });
  const tools = [{
    name: "read_doc", description: "Read a scoped in-memory document", permissions: [], effect: "read",
    inputSchema: { type: "object", additionalProperties: false },
    execute(_input, context) {
      assert.deepEqual(context.resources, { notes: note });
      return { ok: true, text: context.resources.notes };
    },
  }];
  const resources = { notes: note, unrelated: "Must not enter either task context." };
  async function measure(label, input) {
    const initialProposals = proposals;
    const start = performance.now();
    const run = runtime.run(input);
    const result = await run.result;
    const elapsedMs = performance.now() - start;
    t.diagnostic(`Synthetic documents (${label}, scripted model, not live model performance): ${JSON.stringify({
      ...result.used, agents: result.allocatedAgents, proposals: proposals - initialProposals, elapsedMs,
    })}`);
    return { run, result };
  }
  try {
    const events = [];
    assert.deepEqual(registry.list(), []);
    // Direct mode scopes resources at the host; delegation must exclude the extra resource from its task contexts.
    const { result: direct } = await measure("direct", { ...request, mode: "direct", tools, resources: { notes: note } });
    check(direct);
    assert.deepEqual(direct.tasks.direct.evidence.value, citation);
    assert.equal(direct.tasks.direct.attempts.at(-1).result.answer, report);
    assert.deepEqual(direct.used, { model: 2, tool: 1, verification: 1 });
    assert.equal(direct.allocatedAgents, 0);
    assert.equal(proposals, 0);
    const { run, result: first } = await measure("delegated", { ...request, tools, resources, onEvent: event => events.push(event) });
    check(first);
    assert.deepEqual(seen, ["extract", "extract", "compose"]);
    assert.equal(first.tasks.extract.agentSource, "created");
    assert.equal(first.tasks.compose.agentSource, "created");
    assert.equal(first.finalEvidence, report);
    assert.deepEqual(first.tasks.extract.evidence.value, direct.tasks.direct.evidence.value);
    assert.equal(first.used.model, 6);
    assert.equal(first.used.tool, 1);
    assert.equal(first.used.verification, 3);
    assert.equal(first.structuredUsage[0].input, 20);
    assert.deepEqual(events.map(event => event.sequence), events.map((_event, index) => index + 1));
    assert.equal((await runtime.status(run.runId)).status, "completed");
    assert.deepEqual(registry.list(), []); // Dynamic agents are temporary by default.
    const published = { ...first.tasks.extract.agent.definition, id: "registered-extractor" };
    registry.register(published);
    const { result: second } = await measure("reused extractor", { ...request, tools, resources });
    check(second);
    assert.equal(second.tasks.extract.agentSource, "registered");
    assert.equal(second.tasks.extract.agent.definition.id, published.id);
    assert.equal(proposals, 3);
    assert.notEqual(first.tasks.extract.agent.instanceId, second.tasks.extract.agent.instanceId);
    assert.equal(second.finalEvidence, first.finalEvidence);
    assert.deepEqual(second.tasks.extract.evidence.value, direct.tasks.direct.evidence.value);
    assert.deepEqual(second.used, { model: first.used.model - 1, tool: first.used.tool, verification: first.used.verification });
  } finally { runtime.close(); registry.close(); }
});

test("clarification pauses without creating agents; direct verification failures and planning budget cannot complete", async () => {
  let calls = 0;
  const checks = [];
  const evidence = { observed: "fixture" };
  const runtime = setup(req => {
    calls++;
    if (modelPlan(req)) {
      return { text: JSON.stringify(req.objective.includes("UTC")
        ? { kind: "direct", tasks: [task("single")] } : { kind: "clarify", question: "Which timezone?" }) };
    }
    return { text: "done" };
  }, {
    verify({ task, answer, events }) {
      checks.push(task.id);
      if (task.id !== "orchestration-result") return { ok: answer === "done", evidence };
      assert.equal(task.objective, request.objective);
      assert.deepEqual(task.acceptance, request.acceptance);
      assert.deepEqual(events, []);
      assert.deepEqual(JSON.parse(answer), [{ taskId: "single", answer: "done", evidence }]);
      return { ok: true, evidence: { verifiedTask: "single" } };
    },
  });
  try {
    const initial = runtime.run(request);
    assert.equal((await initial.result).clarification, "Which timezone?");
    assert.equal(calls, 1);
    assert.equal((await runtime.resume({ runId: initial.runId }).result).status, "clarification");
    const result = await runtime.resume({ runId: initial.runId, clarification: "UTC" }).result;
    check(result);
    assert.equal(result.allocatedAgents, 0);
    assert.equal(calls, 3);
    assert.deepEqual(checks, ["single", "orchestration-result"]);
    assert.equal(result.used.verification, 2);
    assert.deepEqual(result.finalEvidence, { verifiedTask: "single" });
  } finally { runtime.close(); }

  const rejected = setup(() => ({ text: "unsubstantiated" }), { limits: { corrections: 1 } });
  try {
    const result = await rejected.run({ ...request, mode: "direct" }).result;
    assert.equal(result.status, "failed");
    assert.equal(result.tasks.direct.attempts.length, 2);
    assert.equal(result.used.verification, 2);
    assert.equal(result.allocatedAgents, 0);
  } finally { rejected.close(); }

  const budgeted = setup(() => ({ text: JSON.stringify({ kind: "direct", tasks: [task("one")] }) }),
    { limits: { model: 1 } });
  try {
    const result = await budgeted.run(request).result;
    assert.equal(result.status, "partial");
    assert.match(result.reason, /model budget/);
    assert.equal(result.used.model, 1);
    assert.deepEqual(result.tasks.one.attempts, []);
  } finally { budgeted.close(); }
});

test("a model-selected direct task can pass while independent verification of the original goal fails", async () => {
  const runtime = setup(req => modelPlan(req)
    ? { text: JSON.stringify({ kind: "direct", tasks: [task("single", { acceptance: ["Check only the draft."] })] }) }
    : { text: "done" },
  {
    limits: { replans: 0 },
    verify({ task, answer }) {
      if (task.id === "orchestration-result") {
        assert.deepEqual(task.acceptance, request.acceptance);
        assert.equal(JSON.parse(answer)[0].answer, "done");
        return { ok: false, reason: "Original acceptance not met" };
      }
      return { ok: answer === "done", evidence: { draftChecked: true } };
    },
  });
  try {
    const result = await runtime.run(request).result;
    assert.equal(result.tasks.single.status, "completed");
    assert.equal(result.status, "partial");
    assert.equal(result.reason, "Original acceptance not met");
    assert.equal(result.finalEvidence, undefined);
  } finally { runtime.close(); }
});

test("cancellation settles an unresponsive planner without releasing the local inference lane", { timeout: 5_000 }, async () => {
  const entered = Promise.withResolvers();
  const latePlan = Promise.withResolvers();
  const queued = Promise.withResolvers();
  let calls = 0;
  const runtime = setup(req => {
    calls++;
    if (modelPlan(req)) {
      entered.resolve(req.signal);
      return latePlan.promise; // Intentionally ignores cancellation.
    }
    return { text: "done" };
  });
  const first = runtime.run(request);
  let second;
  try {
    const plannerSignal = await entered.promise;
    first.cancel();
    const cancelled = await first.result;
    assert.equal(cancelled.status, "cancelled");
    assert.equal(plannerSignal.aborted, true);
    assert.equal(cancelled.plan, undefined);
    assert.equal(cancelled.used.model, 1);
    second = runtime.run({ ...request, mode: "direct", onEvent(event) {
      if (event.type === "route") queued.resolve();
    } });
    await queued.promise;
    await setImmediate();
    assert.equal(calls, 1);
    latePlan.resolve({ text: JSON.stringify({ kind: "direct", tasks: [task("too-late")] }), usage: { input: 1, output: 1 } });
    check(await second.result);
    assert.equal(calls, 2);
    const persisted = await runtime.status(first.runId);
    assert.equal(persisted.status, "cancelled");
    assert.equal(persisted.plan, undefined);
    assert.deepEqual(persisted.structuredUsage, []);
  } finally {
    first.cancel();
    second?.cancel();
    latePlan.resolve({ text: "{}" });
    await Promise.allSettled([first.result, ...(second ? [second.result] : [])]);
    runtime.close();
  }
});

test("the deadline settles an unresponsive final verifier and discards late evidence", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const entered = Promise.withResolvers();
  const lateVerification = Promise.withResolvers();
  const runtime = setup(req => modelPlan(req)
    ? { text: JSON.stringify({ kind: "direct", tasks: [task("single")] }) }
    : { text: "done" },
  {
    limits: { timeoutMs: 1_000 },
    verify({ task, answer, signal }) {
      if (task.id !== "orchestration-result") return { ok: answer === "done", evidence: { observed: true } };
      entered.resolve(signal);
      return lateVerification.promise; // Intentionally ignores its deadline.
    },
  });
  const run = runtime.run(request);
  try {
    const verifierSignal = await entered.promise;
    t.mock.timers.tick(1_000);
    const partial = await run.result;
    assert.equal(partial.status, "partial");
    assert.match(partial.reason, /deadline exhausted/);
    assert.equal(verifierSignal.aborted, true);
    assert.equal(partial.tasks.single.status, "completed");
    assert.equal(partial.used.verification, 2);
    lateVerification.resolve({ ok: true, evidence: "too late" });
    await setImmediate();
    const persisted = await runtime.status(run.runId);
    assert.equal(persisted.status, "partial");
    assert.equal(persisted.finalEvidence, undefined);
    assert.equal(persisted.finalVerificationId, undefined);
  } finally {
    run.cancel();
    lateVerification.resolve({ ok: false });
    await run.result.catch(() => {});
    runtime.close();
  }
});

test("durable resume requires exact approval and rechecks current tool policy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vain-orchestration-"));
  const journal = createFileOrchestrationJournal(dir);
  let writes = 0;
  const tools = [{ ...pendingWrite, execute: () => (++writes, { ok: true }) }];
  const model = ({ messages }) => messages.some(message => message.role === "tool")
    ? { text: "done" } : { calls: [{ name: "publish", input: {} }] };
  const first = setup(model, { journal });
  const restricted = setup(model, { journal: createFileOrchestrationJournal(dir), toolPolicy: () => "deny",
    verify: ({ events }) => ({ ok: events.some(event => event.type === "tool-result" && JSON.parse(event.data.result).ok),
      evidence: { published: true } }) });
  try {
    const pending = await first.run({ ...request, mode: "direct", tools }).result;
    assert.equal(pending.status, "blocked", pending.reason);
    assert.equal(pending.approval.kind, "tool");
    assert.equal(writes, 0);
    await assert.rejects(restricted.resume({ runId: pending.runId, tools,
      approval: { id: "old-approval", decision: "allow" } }).result, /does not match/);
    const result = await restricted.resume({ runId: pending.runId, tools,
      approval: { id: pending.approval.id, decision: "allow" } }).result;
    assert.notEqual(result.status, "completed");
    assert.equal(writes, 0);
  } finally {
    first.close();
    restricted.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("lost result after a durable write intent is recovered as unknown and is never replayed", async () => {
  const journal = createMemoryOrchestrationJournal();
  let writes = 0;
  let loseResult = true;
  const model = ({ messages }) => messages.some(message => message.role === "tool")
    ? { text: "done" } : { calls: [{ name: "publish", input: {} }] };
  const brokenJournal = {
    read: journal.read,
    commit(key, expected, state) {
      const events = Object.values(state.turns).flat();
      if (loseResult && events.some(event => event.type === "tool-result")) {
        loseResult = false;
        throw new Error("simulated journal failure");
      }
      return journal.commit(key, expected, state);
    },
  };
  const tools = [{ ...pendingWrite, execute: () => (++writes, { ok: true }) }];
  const first = setup(model, { journal: brokenJournal, toolPolicy: () => "allow" });
  const next = setup(model, { journal, toolPolicy: () => "allow" });
  try {
    const run = first.run({ ...request, mode: "direct", tools });
    await assert.rejects(run.result, /journal failure/);
    assert.equal(writes, 1);
    await assert.rejects(next.resume({ runId: run.runId, tools }).result, /interrupted worker/);
    const result = await next.resume({ runId: run.runId, tools, recoverInterrupted: true }).result;
    assert.equal(result.status, "blocked", result.reason);
    assert.equal(result.unknownEffect.tool, "publish");
    assert.equal(writes, 1);
    assert.equal((await next.resume({ runId: run.runId, tools }).result).unknownEffect.tool, "publish");
    assert.equal(writes, 1);
  } finally { first.close(); next.close(); }
});

test("cancellation prevents subsequent tasks from starting", async () => {
  const registry = createRegistry({ consumerId: "test-consumer" });
  registry.register({ id: "ready", version: 1, instructions: "Work in order.", capabilities: [], tools: [],
    model: {}, budget: { modelRounds: 2, toolCalls: 0, timeoutMs: 10_000 } });
  const entered = Promise.withResolvers();
  let taskCalls = 0;
  const runtime = setup(req => {
    if (modelPlan(req)) return { text: JSON.stringify({ kind: "delegate", tasks: [task("first"), task("second")] }) };
    taskCalls++;
    entered.resolve();
    return new Promise((_resolve, reject) => {
      req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true });
    });
  }, { registry });
  try {
    const run = runtime.run(request);
    await entered.promise;
    run.cancel();
    assert.equal((await run.result).status, "cancelled");
    assert.equal(taskCalls, 1);
  } finally { runtime.close(); registry.close(); }
});

test("replan keeps completed tasks and its dependents only receive verified evidence", async () => {
  const registry = createRegistry({ consumerId: "test-consumer" });
  registry.register({ id: "worker", version: 1, instructions: "Work on the assigned task only.",
    capabilities: [], tools: [], model: {}, budget: { modelRounds: 2, toolCalls: 0, timeoutMs: 10_000 } });
  const verified = task("verified");
  let plans = 0;
  const work = [];
  const runtime = setup(req => {
    if (modelPlan(req)) {
      plans++;
      return { text: JSON.stringify({ kind: "delegate", tasks: [
        verified, task(plans === 1 ? "unverifiable" : "fixed", { dependsOn: ["verified"] }),
      ] }) };
    }
    const { objective } = JSON.parse(req.objective);
    work.push(objective);
    if (objective !== "verified") {
      assert.deepEqual(req.resources.dependencyEvidence.map(entry => entry.value), ["observed-evidence"]);
      assert.ok(!JSON.stringify(req.messages).includes("private raw answer"));
    }
    return { text: objective === "verified" ? "private raw answer" : objective };
  }, {
    registry, limits: { corrections: 0, replans: 1 },
    verify({ task, answer }) {
      if (task.id === "verified") return { ok: true, evidence: "observed-evidence" };
      if (task.id === "unverifiable") return { ok: false, reason: "missing citation" };
      return { ok: answer.includes("fixed"), evidence: "verified" };
    },
  });
  try {
    const result = await runtime.run(request).result;
    check(result);
    assert.deepEqual(work, ["verified", "unverifiable", "fixed"]);
    assert.equal(result.tasks.verified.attempts.length, 1);
    assert.equal(result.superseded[0].tasks.unverifiable.status, "failed");
    assert.equal(result.replans, 1);
  } finally { runtime.close(); registry.close(); }
});

test("a resumed approval cannot transfer context after consent is withdrawn", async () => {
  const journal = createMemoryOrchestrationJournal();
  const remote = { ...local, id: "remote", remote: true };
  const policy = { candidates: [remote], destinations: [remote], outboundConsent: [remote] };
  let writes = 0;
  const tools = [{ ...pendingWrite, execute: () => (++writes, { ok: true }) }];
  const initial = setup(() => ({ calls: [{ name: "publish", input: {} }] }), { journal, routing: policy });
  const offline = setup(() => assert.fail("Revoked route received context"), {
    journal, routing: { ...policy, outboundConsent: [], localOnly: true },
  });
  try {
    const before = await initial.run({ ...request, mode: "direct", tools }).result;
    assert.equal(before.approval.kind, "tool");
    const after = await offline.resume({ runId: before.runId, tools,
      approval: { id: before.approval.id, decision: "allow" } }).result;
    assert.equal(after.status, "blocked");
    assert.match(after.reason, /local-only/);
    assert.equal(writes, 0);
  } finally { initial.close(); offline.close(); }
});

test("reopening an approved agent proposal preserves its identity and completed work is not repeated", async () => {
  const journal = createMemoryOrchestrationJournal();
  const registry = createRegistry({ consumerId: "test-consumer" });
  registry.register({ id: "reader", version: 1, instructions: "Observe only.", capabilities: ["extract"], tools: [],
    model: {}, budget: { modelRounds: 2, toolCalls: 0, timeoutMs: 10_000 } });
  let firstTaskCalls = 0;
  const model = req => {
    if (modelPlan(req)) return { text: JSON.stringify({ kind: "delegate", tasks: [
      task("observe", { capabilities: ["extract"] }), task("report", { capabilities: ["report"], dependsOn: ["observe"] }),
    ] }) };
    if (modelProposal(req)) return { text: JSON.stringify({ instructions: "Report observations.", capabilities: ["report"],
      tools: [], model: {}, budget: { modelRounds: 2, toolCalls: 0, timeoutMs: 10_000 } }) };
    if (JSON.parse(req.objective).objective === "observe") firstTaskCalls++;
    return { text: "done" };
  };
  const options = { journal, registry,
    verify: ({ answer }) => ({ ok: answer.includes("done"), evidence: ["observed"] }) };
  const first = setup(model, options);
  const next = setup(model, options);
  try {
    const before = await first.run(request).result;
    assert.equal(before.status, "blocked", before.reason);
    assert.equal(before.approval.kind, "agent");
    assert.equal(before.tasks.observe.status, "completed");
    assert.equal(firstTaskCalls, 1);
    const approved = await next.resume({ runId: before.runId,
      approval: { id: before.approval.id, decision: "allow", persistAgent: true } }).result;
    check(approved);
    assert.equal(approved.tasks.report.agent.definition.id, before.approval.definition.id);
    assert.ok(registry.get(before.approval.definition.id, 1));
    assert.equal(firstTaskCalls, 1);
  } finally { first.close(); next.close(); registry.close(); }
});

test("malformed planning output is retried with the validation error fed back and then succeeds", async () => {
  const plans = [];
  const runtime = setup(req => {
    if (modelPlan(req)) {
      plans.push(req.objective);
      if (plans.length === 1) return { text: "{ kind: direct" };
      assert.match(req.objective, /Your previous reply was rejected/);
      return { text: JSON.stringify({ kind: "direct", tasks: [task("single")] }) };
    }
    return { text: "done" };
  }, {
    verify({ task, answer }) {
      if (task.id !== "orchestration-result") return { ok: answer === "done", evidence: { observed: "fixture" } };
      return { ok: true, evidence: { verifiedTask: "single" } };
    },
  });
  try {
    const result = await runtime.run(request).result;
    assert.equal(result.status, "completed", result.reason);
    assert.equal(plans.length, 2);
    assert.equal(result.used.model, 3); // planning, retry, task
    assert.equal(result.allocatedAgents, 0);
    assert.equal(result.tasks.single.attempts.length, 1);
    assert.equal(result.used.verification, 2);
  } finally { runtime.close(); }
});

test("persistent invalid planning output is rejected before any task runs after bounded retries", async () => {
  let plans = 0;
  const runtime = setup(req => {
    if (modelPlan(req)) {
      plans++;
      return { text: JSON.stringify({ kind: "direct", tasks: [{ ...task("single"), extra: true }] }) };
    }
    return { text: "done" };
  });
  try {
    const result = await runtime.run(request).result;
    assert.equal(result.status, "failed");
    assert.equal(plans, 3);
    assert.equal(result.used.model, 3);
    assert.equal(result.used.tool, 0);
    assert.equal(result.tasks.single, undefined);
    assert.equal(result.allocatedAgents, 0);
    assert.match(result.reason, /Unexpected planning fields/);
  } finally { runtime.close(); }
});
