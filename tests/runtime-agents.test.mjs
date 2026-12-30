import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRegistry, selectAgentModel } from "../build/runtime/agents.js";

const local = { provider: "local", destination: "local-docs" };
const cloud = { provider: "cloud", destination: "approved-region" };
const otherCloud = { provider: "other-cloud", destination: "other-region" };
const capability = "documents.citations";
const budget = { modelRounds: 2, toolCalls: 1, timeoutMs: 2000 };
const candidate = (id, patch = {}) => ({
  ...local, id, model: `${id}-model`, remote: false, available: true, protocolCompatible: true,
  contextWindow: 2048, capabilities: [capability], ...patch,
});
const proposal = (patch = {}) => ({
  instructions: "Extract citations from a synthetic document.", capabilities: [capability],
  tools: ["readDocument"], model: { capabilities: [capability] }, budget: { ...budget }, ...patch,
});
const definition = (patch = {}) => ({ ...proposal(), id: "reader", version: 1, ...patch });
const modelRequest = (patch = {}) => ({
  candidates: [candidate("reader-model")], destinations: [local], capabilities: [capability], contextTokens: 512, ...patch,
});
const request = (patch = {}) => ({
  runId: "run", policy: { tools: ["readDocument"], budget, maxAgents: 4, factoryMode: "automatic" },
  model: modelRequest(), capabilities: [capability], ...patch,
});
const policyOf = (patch) => ({ ...request().policy, ...patch });
const memory = (t) => {
  const registry = createRegistry({ consumerId: "documents" });
  t.after(() => registry.close());
  return registry;
};

test("the empty registry supports direct selection and creates temporary isolated agents", async (t) => {
  const registry = memory(t);
  assert.deepEqual(registry.list(), []);
  assert.equal(selectAgentModel(modelRequest()).status, "selected");
  assert.deepEqual(registry.list(), []);

  const first = await registry.resolve(request({ proposal: proposal() }));
  assert.equal(first.status, "ready");
  assert.equal(first.source, "created");
  first.instance.context.privateNote = "fixture-only";
  const execution = registry.startExecution(first.instance);
  assert.equal(execution.instanceId, first.instance.id);
  assert.equal(execution.definition.version, 1);
  assert.deepEqual(registry.list(), []);
  assert.equal(registry.get(execution.definition.id), undefined);
  assert.deepEqual(registry.getExecution(execution.id), execution);
  assert.doesNotMatch(JSON.stringify(execution), /privateNote|fixture-only/);
  assert.throws(() => registry.startExecution(first.instance), /unused/);
  assert.throws(() => registry.startExecution({ ...first.instance }), /issued by this registry/);

  const second = await registry.resolve(request({ proposal: proposal() }));
  assert.equal(second.status, "ready");
  assert.notEqual(second.instance.id, first.instance.id);
  assert.notEqual(second.instance.definition.id, first.instance.definition.id);
  assert.equal(second.instance.context.privateNote, undefined);
});

test("registered definitions are reused, explicitly selectable and immutable in execution history", async (t) => {
  const registry = memory(t);
  const original = definition();
  registry.register(original);
  original.tools.push("unexpected");
  const reused = await registry.resolve(request({ proposal: { invalid: true } }));
  assert.equal(reused.status, "ready");
  assert.equal(reused.source, "registered");
  assert.deepEqual(reused.instance.definition.tools, ["readDocument"]);
  const execution = registry.startExecution(reused.instance);
  const direct = await registry.resolve(request({ definitionId: "reader", policy: policyOf({ factoryMode: "disabled" }) }));
  assert.equal(direct.status, "ready");
  reused.instance.context.privateNote = "different-instance";
  assert.equal(direct.instance.context.privateNote, undefined);

  registry.register(definition({ version: 3, instructions: "New instructions" }));
  assert.throws(() => registry.register(definition({ version: 2 })), /version must increase/);
  assert.equal(registry.get("reader").version, 3);
  assert.equal(registry.retire("reader"), true);
  assert.equal(registry.retire("reader"), false);
  assert.deepEqual(registry.list(), []);
  assert.equal(registry.get("reader"), undefined);
  assert.equal(registry.get("reader", 1).instructions, proposal().instructions);
  assert.equal(registry.getExecution(execution.id).definition.instructions, proposal().instructions);
  const retired = await registry.resolve(request({ definitionId: "reader", proposal: proposal() }));
  assert.match(retired.reason, /No active agent definition/);
});

test("invalid proposals do not reach approval and the factory enforces policy, budget and run allocation limits", async (t) => {
  const registry = memory(t);
  const limits = policyOf({ factoryMode: "approval-required", maxAgents: 1 });
  const invalidCases = [
    [{ ...proposal(), shell: true }, /proposal schema/],
    [proposal({ id: "pretend-registered", version: 8 }), /proposal schema/],
    [proposal({ tools: ["deleteDocument"] }), /forbidden agent tools/],
    [proposal({ model: { destinations: [local, cloud] } }), /forbidden model destination/],
    [proposal({ model: { capabilities: ["unsupported"] } }), /missing required model capabilities/],
    [proposal({ budget: { ...budget, toolCalls: 2 } }), /exceeds task limit: toolCalls/],
    [proposal({ budget: { ...budget, timeoutMs: Infinity } }), /Invalid agent budget/],
    [proposal({ budget: { ...budget, maxAgents: 50 } }), /budget schema/],
  ];
  for (const [invalid, reason] of invalidCases) {
    const outcome = await registry.resolve(request({
      policy: limits, proposal: invalid, approveCreation: () => assert.fail("Invalid proposal must not reach approval"),
    }));
    assert.equal(outcome.status, "blocked");
    assert.match(outcome.reason, reason);
  }
  const off = await registry.resolve(request({ proposal: proposal(), policy: policyOf({ factoryMode: "disabled" }) }));
  assert.match(off.reason, /factory disabled/);
  const approved = await registry.resolve(request({
    policy: limits, proposal: proposal(), approveCreation: () => ({ approve: true }),
  }));
  assert.equal(approved.status, "ready");
  assert.deepEqual(registry.list(), []);
  assert.match((await registry.resolve(request({ policy: limits, proposal: proposal() }))).reason, /Agent limit reached/);
  assert.equal((await registry.resolve(request({ runId: "other", proposal: proposal() }))).status, "ready");
});

test("ineligible registered agents cannot widen policy or silently replace a direct request", async (t) => {
  const registry = memory(t);
  registry.register(definition({ tools: ["deleteDocument"] }));
  const result = await registry.resolve(request({ definitionId: "reader", proposal: proposal() }));
  assert.equal(result.status, "blocked");
  assert.match(result.reason, /forbidden agent tools/);
  const created = await registry.resolve(request({ proposal: proposal() }));
  assert.equal(created.status, "ready");
  assert.equal(created.source, "created");
  assert.deepEqual(created.instance.definition.tools, ["readDocument"]);
});

test("creation approval is explicit, proposal-scoped and separate from persistence and outbound consent", async (t) => {
  const registry = memory(t);
  const input = request({
    proposal: proposal(), proposalKey: "extract-citations", policy: policyOf({ factoryMode: "approval-required", maxAgents: 1 }),
  });
  const pending = await registry.resolve(input);
  assert.equal(pending.status, "approval-required");
  assert.equal(pending.definition.instructions, input.proposal.instructions);
  assert.deepEqual(registry.list(), []);
  const denied = await registry.resolve({ ...input, approveCreation: () => ({ approve: false, persist: true }) });
  assert.equal(denied.status, "blocked");
  const noTransfer = await registry.resolve({
    ...input, model: modelRequest({ candidates: [candidate("cloud", { ...cloud, remote: true })], destinations: [cloud] }),
    approveCreation: () => assert.fail("Creation consent is not outbound consent"),
  });
  assert.match(noTransfer.reason, /outbound consent required/);

  let approvedSnapshot;
  const ready = await registry.resolve({
    ...input, approveCreation: (snapshot) => {
      approvedSnapshot = snapshot;
      assert.ok(Object.isFrozen(snapshot.model));
      return { approve: true, persist: true };
    },
  });
  assert.equal(ready.status, "ready");
  assert.deepEqual(approvedSnapshot, pending.definition);
  assert.deepEqual(ready.instance.definition, approvedSnapshot);
  assert.deepEqual(registry.list(), [approvedSnapshot]);
  const reused = await registry.resolve({ ...input, runId: "later", proposal: undefined });
  assert.equal(reused.source, "registered");
});

test("registry checks definition-specific context and revalidates outbound consent after waiting for approval", async (t) => {
  const registry = memory(t);
  const candidateCloud = candidate("cloud", { ...cloud, remote: true });
  const model = modelRequest({ candidates: [candidateCloud], destinations: [cloud], outboundConsent: [cloud] });
  const input = request({ model, proposal: proposal(), policy: policyOf({ factoryMode: "approval-required" }) });
  const oversized = await registry.resolve({
    ...input, contextTokensForDefinition: (agent) => 2048 + agent.instructions.length,
    approveCreation: () => assert.fail("Oversized context must not reach approval"),
  });
  assert.match(oversized.reason, /context does not fit/);
  const revoked = await registry.resolve({
    ...input, approveCreation: () => {
      model.outboundConsent = [];
      return { approve: true, persist: true };
    },
  });
  assert.match(revoked.reason, /outbound consent required/);
  assert.deepEqual(registry.list(), []);
});

test("simultaneous approvals cannot exceed one run's allocation limit", async (t) => {
  const registry = memory(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const input = request({
    proposal: proposal(), policy: policyOf({ factoryMode: "approval-required", maxAgents: 1 }),
    approveCreation: async () => { await gate; return { approve: true, persist: true }; },
  });
  const first = registry.resolve(input);
  const second = registry.resolve(input);
  release();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ["blocked", "ready"]);
  assert.equal(registry.list().length, 1);
});

test("SQLite scopes latest definitions, snapshots and allocation limits to the consumer across restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vain-runtime-agents-"));
  const databasePath = join(dir, "agents.sqlite");
  const open = (consumerId) => createRegistry({ consumerId, databasePath });
  const opened = [];
  t.after(async () => {
    for (const registry of opened) registry.close();
    await rm(dir, { recursive: true, force: true });
  });
  const first = open("documents");
  opened.push(first);
  first.register(definition());
  const result = await first.resolve(request({ policy: policyOf({ maxAgents: 1 }) }));
  const saved = first.startExecution(result.instance);
  first.register(definition({ version: 2, instructions: "Revised" }));
  assert.equal(first.retire("reader"), true);
  const transient = await first.resolve(request({ runId: "temporary", proposal: proposal() }));
  const transientRecord = first.startExecution(transient.instance);
  const persisted = await first.resolve(request({
    runId: "persistent", proposal: proposal(), policy: policyOf({ factoryMode: "approval-required" }),
    approveCreation: () => ({ approve: true, persist: true }),
  }));
  first.close();

  const second = open("documents");
  const other = open("other-consumer");
  opened.push(second, other);
  assert.equal(second.get("reader"), undefined);
  assert.equal(second.get("reader", 2).instructions, "Revised");
  assert.deepEqual(second.getExecution(saved.id), saved);
  assert.deepEqual(second.getExecution(transientRecord.id), transientRecord);
  assert.equal(second.get(transientRecord.definition.id), undefined);
  assert.deepEqual(second.get(persisted.instance.definition.id), persisted.instance.definition);
  assert.match((await second.resolve(request({ policy: policyOf({ maxAgents: 1 }) }))).reason, /Agent limit reached/);
  assert.equal(other.get("reader", 1), undefined);
  assert.equal(other.getExecution(saved.id), undefined);
  assert.equal(other.getExecution(transientRecord.id), undefined);
  other.register(definition({ instructions: "Consumer B" }));
  assert.equal((await other.resolve(request({ policy: policyOf({ maxAgents: 1 }) }))).status, "ready");
  assert.notEqual(second.get("reader", 1).instructions, other.get("reader", 1).instructions);
});

test("domain routing prefers eligible local models, ranks by measurements and breaks ties deterministically", () => {
  const measured = (successes, attempts) => [{ capability, successes, attempts }];
  const a = candidate("a", { evidence: measured(1, 4) });
  const z = candidate("z", { evidence: measured(3, 4) });
  const remote = candidate("remote", { ...cloud, remote: true, evidence: measured(4, 4) });
  const narrow = candidate("narrow", { contextWindow: 511, evidence: measured(4, 4) });
  const unknownProtocol = candidate("unknown", { protocolCompatible: false, evidence: measured(4, 4) });
  const candidates = [remote, a, narrow, z, unknownProtocol];
  const input = modelRequest({ candidates, destinations: [local, cloud], outboundConsent: [cloud] });
  const route = selectAgentModel(input);
  assert.equal(route.candidate.id, "z");
  assert.match(route.reason, /75\.0% across 4 attempts/);
  assert.deepEqual(route.rejected, [
    { id: "narrow", reason: "context does not fit" },
    { id: "unknown", reason: "protocol compatibility not verified" },
  ]);
  assert.deepEqual(selectAgentModel({ ...input, candidates: [...candidates].reverse() }), route);
  assert.equal(selectAgentModel(modelRequest({ candidates: [candidate("z"), candidate("a")] })).candidate.id, "a");
});

test("pins, exact consent and retry locks never select an unauthorized replacement", () => {
  const candidates = [
    candidate("local"), candidate("cloud", { ...cloud, remote: true }),
    candidate("other-cloud", { ...otherCloud, remote: true }),
  ];
  const input = modelRequest({ candidates, destinations: [local, cloud, otherCloud] });
  assert.match(selectAgentModel({ ...input, pin: "cloud" }).reason, /outbound consent required/);
  assert.match(selectAgentModel({ ...input, pin: "cloud", outboundConsent: [otherCloud] }).reason, /outbound consent required/);
  assert.match(selectAgentModel({ ...input, pin: "cloud", outboundConsent: [cloud], localOnly: true }).reason, /local-only/);
  assert.match(selectAgentModel({ ...input, pin: "other-cloud", destinations: [local, cloud], outboundConsent: [otherCloud] }).reason, /not allowed/);
  assert.match(selectAgentModel({ ...input, pin: "cloud", requirements: { pin: "local" } }).reason, /pins conflict/);

  const first = selectAgentModel({ ...input, pin: "cloud", outboundConsent: [cloud] });
  assert.equal(first.candidate.id, "cloud");
  const failure = candidates.map((item) => item.id === "cloud" ? { ...item, available: false } : item);
  for (const retry of [{ pin: first.candidate.id }, { lockedDestination: first.candidate }]) {
    const outcome = selectAgentModel({ ...input, ...retry, candidates: failure, outboundConsent: [cloud, otherCloud] });
    assert.equal(outcome.status, "blocked");
    assert.match(outcome.reason, /unavailable/);
  }
});
