import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createEngine, createEngineTelemetryObserver } from "vain/runtime/v1";

const eventName = "vain.runtime.turn.settled";
const timingFields = {
  duration_ms: "durationMs",
  active_ms: "activeMs",
  approval_ms: "approvalMs",
  inference_ms: "inferenceMs",
  tool_ms: "toolMs",
  first_output_ms: "firstOutputMs",
};

test("the public engine observes committed pauses and completion without forwarding turn content", async () => {
  const committed = [], observed = [];
  const span = {
    addEvent(name, attributes) {
      observed.push({ name, attributes, checkpoint: committed.at(-1), receiver: this });
      return this;
    },
  };
  const engine = createEngine({
    hooks: { onEvent: createEngineTelemetryObserver(span.addEvent.bind(span)) },
    journal: {
      async appendEvents(_sessionId, _turnId, events) { committed.push(...structuredClone(events)); },
      async readSession() { return committed.length ? structuredClone(committed) : null; },
    },
    tools: [{
      name: "private_tool", description: "Synthetic write, no I/O", effect: "write", permissions: [],
      inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
      execute: () => ({ ok: true, payload: "private result" }),
    }],
    model: ({ messages }) => messages.some(message => message.role === "tool")
      ? { text: "private answer", usage: { input: 12, output: 4 } }
      : { calls: [{ name: "private_tool", input: { value: "private argument" } }] },
    verify: () => ({ ok: true, evidence: "private evidence" }),
  });
  const paused = await engine.run({
    sessionId: "private-session", turnId: "private-turn",
    objective: "private prompt", resources: { value: "private resource" },
  }).result;
  assert.equal(paused.status, "blocked");
  assert.equal(observed.length, 1);
  assert.equal(observed[0].checkpoint.type, "execution-checkpoint");
  assert.equal(observed[0].checkpoint.data.runtimePause.status, "blocked");

  const { sessionId, turnId } = paused;
  const complete = await engine.resume({ sessionId, turnId, approval: { id: paused.approval.id, decision: "allow" } }).result;
  assert.equal(complete.status, "completed");
  assert.equal(complete.answer, "private answer");
  assert.equal(complete.verification.ok, true);
  assert.equal(observed.length, 2);
  assert.equal(observed[1].checkpoint.type, "complete");
  for (const [result, record] of [[paused, observed[0]], [complete, observed[1]]]) {
    const { name, attributes, checkpoint, receiver } = record;
    assert.equal(name, eventName);
    assert.equal(receiver, span);
    const diagnostics = Object.fromEntries(Object.entries(timingFields)
      .filter(([, key]) => checkpoint.diagnostics[key] !== undefined)
      .map(([name, key]) => [name, checkpoint.diagnostics[key]]));
    assert.deepEqual(attributes, { status: result.status, rounds: result.rounds, calls: result.calls, ...diagnostics });
  }
  assert.equal(observed[1].attributes.rounds, 2);
  assert.equal(observed[1].attributes.calls, 1);
  assert.ok(committed.some(event => event.type === "delta"));
  assert.ok(committed.some(event => event.type === "tool-result"));
  assert.ok(committed.some(event => event.type === "execution-checkpoint" && event.data.runtimeResumed));
  assert.deepEqual(await engine.resume({ sessionId, turnId }).result, complete);
  assert.equal(observed.length, 2);
});

test("an uncommitted completion is not observed", async () => {
  const observed = [];
  const engine = createEngine({
    model: () => ({ text: "answer" }),
    hooks: { onEvent: createEngineTelemetryObserver((...args) => observed.push(args)) },
    journal: {
      async appendEvents(_sessionId, _turnId, events) {
        if (events.some(event => event.type === "complete")) throw new Error("synthetic journal failure");
      },
      async readSession() { return null; },
    },
  });
  await assert.rejects(engine.run({ objective: "offline fixture" }).result, /journal failure/i);
  assert.deepEqual(observed, []);
});

test("the observer ignores unrelated events and sanitizes hostile synthetic inputs without coercion", () => {
  const observed = [];
  const observe = createEngineTelemetryObserver((...args) => observed.push(args));
  let getterCalls = 0;
  const getter = () => { getterCalls++; throw new Error("input getter"); };
  const proxy = new Proxy({}, { getOwnPropertyDescriptor: getter });
  const hostileValue = { valueOf: getter, toString: getter };
  for (const event of [null, proxy, { get type() { return getter(); } },
    Object.create({ type: "complete", data: { status: "completed" } }),
    { type: "complete", data: { status: hostileValue } },
    { type: "complete", data: { status: "private status" } },
    { type: "execution-checkpoint", data: { runtimePause: { status: "completed" } } },
    { type: "execution-checkpoint", data: { runtimeCandidate: "private candidate" } },
    { type: "execution-checkpoint", data: { runtimeVerification: { ok: true } } },
    ...["delta", "tool-output", "model-round", "tool-result", "approval", "error", "private name"]
      .map(type => ({ type, get data() { return getter(); } })),
  ]) assert.doesNotThrow(() => observe(event));
  assert.deepEqual(observed, []);
  assert.equal(getterCalls, 1); // The throwing proxy trap is caught; property getters are not invoked.

  observe({
    type: "complete", get id() { return getter(); },
    data: { status: "failed", rounds: "12", calls: -0, get reason() { return getter(); } },
    diagnostics: Object.assign(Object.create({ toolMs: 42 }), {
      durationMs: 2 ** 31 - 1, activeMs: 2 ** 31, approvalMs: NaN, inferenceMs: 1.5,
      firstOutputMs: Infinity, usage: { input: 33, output: 7 }, status: "completed",
    }),
  });
  observe({
    type: "execution-checkpoint",
    data: { runtimePause: { status: "cancelled", rounds: -1, calls: hostileValue }, status: "failed" },
    diagnostics: { get durationMs() { return getter(); }, activeMs: 4 },
  });
  assert.deepEqual(observed, [
    [eventName, { status: "failed", calls: 0, duration_ms: 2 ** 31 - 1 }],
    [eventName, { status: "cancelled", active_ms: 4 }],
  ]);
  assert.equal(getterCalls, 1);
});

test("throwing and rejecting host callbacks do not break engine runs or other observers", async () => {
  const failure = new Error("synthetic callback failure");
  for (const addEvent of [() => { throw failure; }, async () => { throw failure; }]) {
    let attempts = 0;
    const received = [];
    const engine = createEngine({
      model: () => ({ text: "offline answer" }),
      hooks: { onEvent: createEngineTelemetryObserver((name, attributes) => {
        attempts++;
        attributes.status = "failed";
        return addEvent(name, attributes);
      }) },
    });
    const run = engine.run({ objective: "offline fixture", onEvent: event => received.push(event) });
    const result = await run.result;
    await setImmediate();
    assert.equal(attempts, 1);
    assert.equal(result.status, "completed");
    assert.equal(result.answer, "offline answer");
    assert.equal(received.at(-1).data.status, "completed");
    assert.deepEqual(await engine.result(run), result);
  }
});
