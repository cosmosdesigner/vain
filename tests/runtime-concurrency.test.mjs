import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { createRegistry } from "../build/runtime/agents.js";
import { createOrchestrator } from "../build/runtime/orchestrator.js";

const reads = ["alpha", "beta"];
const consumerId = "read-wave";
const route = { id: "local", model: "fixture", provider: "scripted", destination: "memory", remote: false,
  available: true, protocolCompatible: true, contextWindow: 65_536, capabilities: ["read-doc", "merge", "publish"] };
const request = { objective: "Inspect the documents and combine their cited evidence.", acceptance: ["Prove the result."] };
const task = (id, capability, toolNames = [], dependsOn = []) =>
  ({ id, objective: id, dependsOn, capabilities: [capability], toolNames, resourceIds: [], acceptance: ["Prove the result."] });
const reader = id => task(id, "read-doc", ["read_doc"]);
const writer = id => task(id, "publish", ["publish_doc"]);
const merge = (...ids) => task("merge", "merge", [], ids);

function controlledReads({ ignoreAbort = false } = {}) {
  const active = new Map();
  const arrivals = new Map();
  const started = [];
  const aborted = [];
  let peak = 0, time = 0;
  const arrival = id => {
    if (!arrivals.has(id)) arrivals.set(id, Promise.withResolvers());
    return arrivals.get(id);
  };
  const tool = {
    name: "read_doc", description: "Independent read-only fixture", permissions: [], effect: "read",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
    async execute({ id }, { signal }) {
      signal.throwIfAborted();
      const done = Promise.withResolvers();
      const abort = () => { aborted.push(id); if (!ignoreAbort) done.reject(signal.reason); };
      signal.addEventListener("abort", abort, { once: true });
      active.set(id, { done, at: time + 10 });
      started.push(id);
      peak = Math.max(peak, active.size);
      arrival(id).resolve();
      try { return await done.promise; }
      finally { active.delete(id); signal.removeEventListener("abort", abort); }
    },
  };
  return {
    tool, started, aborted, arrived: id => arrival(id).promise, active: () => [...active.keys()],
    report: () => ({ controlledReadTime: time, readPeak: peak }),
    release(...ids) {
      for (const id of ids) {
        const read = active.get(id);
        assert.ok(read, `No pending read for ${id}`);
        time = Math.max(time, read.at);
        read.done.resolve({ ok: true, id, citation: `[${id}]` });
      }
    },
  };
}

function fixture(tasks, read, options = {}) {
  const registry = createRegistry({ consumerId });
  for (const [capability, tools] of [["read-doc", ["read_doc"]], ["merge", []], ["publish", ["publish_doc"]]]) {
    registry.register({ id: capability, version: 1, instructions: "Use observed evidence.", capabilities: [capability],
      tools, model: {}, budget: { modelRounds: 2, toolCalls: tools.length, timeoutMs: 8_000 } });
  }
  const modelTasks = [];
  let inferences = 0, inferencePeak = 0, modelCalls = 0;
  const runtime = createOrchestrator({
    consumerId, registry, factoryMode: "disabled",
    routing: { candidates: [route], destinations: [route], localOnly: true },
    async verify({ answer, events, task }) {
      if (task.id === "orchestration-result") {
        const rows = JSON.parse(answer);
        return { ok: rows.length === tasks.length && rows.every(row => row.evidence !== null),
          evidence: Object.fromEntries(rows.map(row => [row.taskId, row.evidence])) };
      }
      if (task.id === "merge") return { ok: answer === task.dependsOn.join(","), evidence: answer };
      const observation = events.find(event => event.type === "tool-result");
      const value = observation && JSON.parse(observation.data.result);
      return { ok: value?.ok === true && answer === value.citation, evidence: value?.citation ?? null };
    },
    modelFor() {
      return async ({ objective, messages, resources, signal }) => {
        inferences++;
        modelCalls++;
        inferencePeak = Math.max(inferencePeak, inferences);
        try {
          await setImmediate(undefined, { signal });
          if (objective.startsWith("Return just one JSON object")) return { text: JSON.stringify({ kind: "delegate", tasks }) };
          const id = JSON.parse(objective).objective;
          modelTasks.push(id);
          if (id === "merge") return { text: resources.dependencyEvidence.map(entry => entry.taskId).join(",") };
          const observed = messages.find(message => message.role === "tool");
          return observed ? { text: observed.result.citation } : {
            calls: [{ name: tasks.find(task => task.id === id).toolNames[0], input: { id } }],
          };
        } finally { inferences--; }
      };
    },
    ...options,
  });
  return {
    runtime, tools: [read.tool], modelTasks,
    report: () => ({ modelCalls, inferencePeak, ...read.report() }),
    close() { runtime.close(); registry.close(); },
  };
}

async function comparison(parallel) {
  const read = controlledReads();
  const f = fixture([...reads.map(reader), merge(...reads)], read, parallel ? { maxConcurrentReadTasks: 2 } : {});
  const start = performance.now();
  const firstVerified = Promise.withResolvers();
  const handle = f.runtime.run({ ...request, tools: f.tools, onEvent(event) {
    if (event.taskId === "alpha" && event.type === "task" && event.turnId) firstVerified.resolve();
  } });
  const beforeSettlement = promise => Promise.race([
    promise, handle.result.then(result => { throw new Error(`Turn ended before its barrier: ${result.reason}`); }),
  ]);
  try {
    await beforeSettlement(read.arrived("alpha"));
    if (parallel) {
      await beforeSettlement(read.arrived("beta"));
      assert.deepEqual((await f.runtime.status(handle.runId)).activeTaskIds, reads);
      assert.deepEqual(read.active().sort(), reads);
      assert.ok(!f.modelTasks.includes("merge"));
      // Finishing one dependency does not unblock a child with two edges.
      read.release("alpha");
      await beforeSettlement(firstVerified.promise);
      assert.equal((await f.runtime.status(handle.runId)).tasks.alpha.status, "completed");
      assert.deepEqual(read.active(), ["beta"]);
      assert.ok(!f.modelTasks.includes("merge"));
      read.release("beta");
    } else {
      assert.deepEqual(read.active(), ["alpha"]);
      assert.ok(!f.modelTasks.includes("beta"));
      read.release("alpha");
      await beforeSettlement(read.arrived("beta"));
      assert.ok(!f.modelTasks.includes("merge"));
      read.release("beta");
    }
    const result = await handle.result;
    assert.equal(result.status, "completed", result.reason);
    assert.deepEqual(result.events.map(event => event.sequence), result.events.map((_event, index) => index + 1));
    const mergeStart = result.events.find(event => event.taskId === "merge" && event.type === "route");
    for (const id of reads) {
      const completed = result.events.findLast(event => event.type === "task" && event.taskId === id);
      assert.ok(completed.sequence < mergeStart.sequence);
    }
    return { evidence: result.finalEvidence, consumption: result.used, ...f.report(), wallMs: performance.now() - start };
  } finally { handle.cancel(); await handle.result.catch(() => {}); f.close(); }
}

test("controlled latency: opt-in real orchestrator overlaps reads with equal evidence and consumption", { timeout: 12_000 }, async t => {
  const sequential = await comparison(false);
  const concurrent = await comparison(true);
  assert.deepEqual(sequential.evidence, { alpha: "[alpha]", beta: "[beta]", merge: "alpha,beta" });
  assert.deepEqual(concurrent.evidence, sequential.evidence);
  assert.deepEqual(sequential.consumption, { model: 6, tool: 2, verification: 4 });
  assert.deepEqual(concurrent.consumption, sequential.consumption);
  assert.equal(sequential.modelCalls, concurrent.modelCalls);
  assert.equal(sequential.inferencePeak, 1);
  assert.equal(concurrent.inferencePeak, 1);
  assert.equal(sequential.readPeak, 1);
  assert.equal(concurrent.readPeak, 2);
  assert.equal(sequential.controlledReadTime, 20);
  assert.equal(concurrent.controlledReadTime, 10);
  // Wall time is diagnostic-only; the controlled clock deterministically measures overlapping reads.
  t.diagnostic(JSON.stringify({ sequential, concurrent }));
});

test("cancellation aborts every in-flight read and admits no later task or dependent", { timeout: 12_000 }, async () => {
  const read = controlledReads();
  const f = fixture([...reads.map(reader), reader("later"), merge(...reads)], read, { maxConcurrentReadTasks: 2 });
  const handle = f.runtime.run({ ...request, tools: f.tools });
  try {
    await Promise.all(reads.map(read.arrived));
    handle.cancel();
    const result = await handle.result;
    assert.equal(result.status, "cancelled", result.reason);
    assert.deepEqual([...read.aborted].sort(), reads);
    assert.deepEqual(read.active(), []);
    assert.equal(result.tasks.later.attempts.length, 0);
    assert.equal(result.tasks.merge.attempts.length, 0);
    assert.equal(result.used.tool, 2);
  } finally { handle.cancel(); await handle.result.catch(() => {}); f.close(); }
});

for (const stop of ["cancel", "deadline"]) {
  test(`global ${stop} settles a wave with unresponsive reads without admitting later work`, { timeout: 5_000 }, async t => {
    if (stop === "deadline") t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const read = controlledReads({ ignoreAbort: true });
    const f = fixture([...reads.map(reader), writer("write"), merge(...reads)], read,
      { maxConcurrentReadTasks: 2, limits: { timeoutMs: 10_000 } });
    const turnResults = new Set();
    const driversFinished = Promise.withResolvers();
    const handle = f.runtime.run({
      ...request, tools: [...f.tools, {
        name: "publish_doc", description: "Must remain unstarted", permissions: ["publish"], effect: "write",
        inputSchema: { type: "object" }, execute() { assert.fail("Write entered after global stop"); },
      }],
      onEvent(event) {
        if (event.type === "task" && event.turnId && reads.includes(event.taskId)) turnResults.add(event.taskId);
        if (turnResults.size === reads.length) driversFinished.resolve();
      },
    });
    const expiredTest = Promise.withResolvers();
    const onHarnessAbort = () => expiredTest.reject(t.signal.reason);
    t.signal.addEventListener("abort", onHarnessAbort, { once: true });
    try {
      await Promise.race([Promise.all(reads.map(read.arrived)), expiredTest.promise]);
      if (stop === "cancel") handle.cancel();
      else {
        t.mock.timers.tick(8_000); // Each turn times out before the global deadline.
        await Promise.race([driversFinished.promise, expiredTest.promise]);
        await setImmediate();
        const draining = await f.runtime.status(handle.runId);
        assert.equal(draining.status, "running");
        assert.equal(draining.activeTaskId, undefined);
        assert.deepEqual(read.active().sort(), reads);
        t.mock.timers.tick(2_000);
      }
      const result = await Promise.race([handle.result, expiredTest.promise]);
      assert.equal(result.status, stop === "cancel" ? "cancelled" : "partial", result.reason);
      assert.deepEqual([...read.aborted].sort(), reads);
      assert.deepEqual(read.active().sort(), reads);
      for (const id of reads) assert.ok(result.tasks[id].attempts[0].result, `Driver ${id} did not settle`);
      assert.equal(result.tasks.write.attempts.length, 0);
      assert.equal(result.tasks.merge.attempts.length, 0);
      assert.equal(result.approval, undefined);
      assert.equal(result.activeTaskId, undefined);
      read.release(...reads);
      await setImmediate();
      assert.deepEqual(await f.runtime.status(handle.runId), result);
    } finally {
      t.signal.removeEventListener("abort", onHarnessAbort);
      handle.cancel();
      read.release(...read.active());
      await handle.result.catch(() => {});
      f.close();
    }
  });
}

test("two ready tasks cannot reserve the same final global tool operation", { timeout: 12_000 }, async () => {
  const read = controlledReads();
  const f = fixture([...reads.map(reader), merge(...reads)], read, { maxConcurrentReadTasks: 2, limits: { tool: 1 } });
  const denied = Promise.withResolvers();
  const handle = f.runtime.run({ ...request, tools: f.tools, onEvent(event) {
    if (event.type === "task" && event.reason === "global_budget") denied.resolve(event.taskId);
  } });
  try {
    const loser = await Promise.race([
      denied.promise, handle.result.then(result => { throw new Error(`Missing budget denial: ${result.reason}`); }),
    ]);
    assert.equal(read.started.length, 1);
    const winner = read.started[0];
    assert.notEqual(winner, loser);
    read.release(winner);
    const result = await handle.result;
    assert.equal(result.status, "partial", result.reason);
    assert.equal(result.used.tool, 1);
    assert.equal(result.tasks[winner].status, "completed");
    assert.equal(result.tasks[loser].status, "blocked");
    assert.equal(result.tasks.merge.attempts.length, 0);
  } finally { handle.cancel(); await handle.result.catch(() => {}); f.close(); }
});

test("write tasks form a barrier and each effect pauses for its own approval", { timeout: 12_000 }, async () => {
  const read = controlledReads();
  const f = fixture([...reads.map(reader), writer("one"), writer("two")], read, { maxConcurrentReadTasks: 2 });
  const writes = [];
  const tools = [...f.tools, {
    name: "publish_doc", description: "Record a synthetic publication", permissions: ["publish"], effect: "write",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
    execute({ id }) {
      assert.deepEqual(read.active(), []);
      writes.push(id);
      return { ok: true, citation: `[${id}]` };
    },
  }];
  const handle = f.runtime.run({ ...request, tools });
  try {
    await Promise.all(reads.map(read.arrived));
    assert.ok(!f.modelTasks.includes("one") && !f.modelTasks.includes("two"));
    read.release(...reads);
    const first = await handle.result;
    assert.equal(first.approval?.taskId, "one");
    assert.equal(first.tasks.two.attempts.length, 0);
    assert.deepEqual(writes, []);
    const second = await f.runtime.resume({ runId: handle.runId, tools,
      approval: { id: first.approval.id, decision: "allow" } }).result;
    assert.equal(second.approval?.taskId, "two");
    assert.deepEqual(writes, ["one"]);
    assert.notEqual(first.approval.id, second.approval.id);
    const final = await f.runtime.resume({ runId: handle.runId, tools,
      approval: { id: second.approval.id, decision: "allow" } }).result;
    assert.equal(final.status, "completed", final.reason);
    assert.deepEqual(writes, ["one", "two"]);
  } finally { handle.cancel(); await handle.result.catch(() => {}); f.close(); }
});

test("a custom policy stays sequential even when optimistic reads are enabled", { timeout: 12_000 }, async () => {
  const read = controlledReads();
  const f = fixture(reads.map(reader), read, { maxConcurrentReadTasks: 2, toolPolicy: () => "allow" });
  const handle = f.runtime.run({ ...request, tools: f.tools });
  try {
    await read.arrived("alpha");
    assert.deepEqual(read.active(), ["alpha"]);
    assert.ok(!f.modelTasks.includes("beta"));
    read.release("alpha");
    await read.arrived("beta");
    read.release("beta");
    const result = await handle.result;
    assert.equal(result.status, "completed", result.reason);
    assert.equal(f.report().readPeak, 1);
  } finally { handle.cancel(); await handle.result.catch(() => {}); f.close(); }
});
