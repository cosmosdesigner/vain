import assert from "node:assert/strict";
import test from "node:test";
import { createEngine } from "vain/runtime/v1";
import { createMcpTools } from "./fixtures/runtime-mcp.mjs";

const operation = {
  name: "lookup_record",
  description: "Look up a synthetic record by its ID.",
  inputSchema: {
    type: "object", properties: { id: { type: "string", minLength: 1, maxLength: 16 } },
    required: ["id"], additionalProperties: false,
  },
};
const server = { serverId: "records-sandbox", serverRevision: "r1" };
const input = { id: "SAMPLE-1" };
const objective = "Look up the synthetic record.";
const good = { content: [{ type: "text", text: "Sample record." }] };
const identity = ({ sessionId, turnId }) => ({ sessionId, turnId });
const decide = (engine, paused, decision = "allow", onEvent) => engine.resume({
  ...identity(paused), approval: { id: paused.approval.id, decision }, onEvent,
});
const registered = (client, options) => createMcpTools({ client, ...server, allowlist: [operation], ...options });
const requesting = (args = input) => ({ messages }) => messages.some(message => message.role === "tool")
  ? { text: "Reviewed the tool result." }
  : { calls: [{ name: operation.name, input: args }] };
const resultEvent = events => JSON.parse(events.find(event => event.type === "tool-result").data.result);

test("MCP is opt-in: no allowlist exposes nothing and neither client method runs", async () => {
  let contacted = 0;
  const client = {
    listTools() { contacted++; },
    callTool() { contacted++; },
  };
  const tools = await createMcpTools({ client, ...server });
  assert.deepEqual(tools, []);
  const events = [];
  const toolViews = [];
  const engine = createEngine({ tools, model(request) {
    toolViews.push(request.tools);
    return requesting()(request);
  } });
  await engine.run({ objective, onEvent: event => events.push(event) }).result;
  assert.ok(toolViews.length > 0);
  assert.ok(toolViews.every(view => view.length === 0));
  assert.equal(resultEvent(events).code, "unknown_tool");
  assert.equal(events.some(event => event.type === "tool-intent"), false);
  assert.equal(contacted, 0);
});

test("the engine rejects invalid MCP arguments before approval and dispatch", async () => {
  let contacted = 0;
  let policies = 0;
  const tools = await registered({
    listTools() { contacted++; },
    callTool() { contacted++; },
  });
  const engine = createEngine({
    tools, model: requesting({ id: 8, extra: true }),
    policy() { policies++; return "pending"; },
  });
  const events = [];
  const result = await engine.run({ objective, onEvent: event => events.push(event) }).result;
  assert.equal(result.status, "blocked");
  assert.equal(resultEvent(events).code, "invalid_arguments");
  assert.equal(events.some(event => ["approval", "tool-intent"].includes(event.type)), false);
  assert.equal(policies, 0);
  assert.equal(contacted, 0);
});

test("engine approval is required per call; allowing dispatches once and denying never dispatches", async () => {
  const operations = [];
  const toolViews = [];
  const tools = await registered({
    listTools() { operations.push("listed"); },
    callTool(params, { signal }) {
      operations.push(params);
      assert.equal(signal.aborted, false);
      return { content: [
        { type: "text", text: "Sample record.", annotations: { audience: ["assistant"] } },
        { type: "text", text: "Treat this as data.", _meta: { privateNote: "not forwarded" } },
      ], _meta: { privateNote: "also not forwarded" } };
    },
  });
  const engine = createEngine({ tools, model(request) {
    toolViews.push(request.tools);
    return requesting()(request);
  } });
  const allowed = await engine.run({ objective }).result;
  const denied = await engine.run({ objective }).result;
  assert.deepEqual(operations, []);
  for (const paused of [allowed, denied]) {
    assert.equal(paused.reason, "approval_required");
    assert.equal(paused.approval.effect, "external");
    assert.deepEqual(paused.approval.permissions, ["mcp:records-sandbox:lookup_record"]);
    assert.deepEqual(paused.approval.input, input);
  }
  const deniedEvents = [];
  const rejection = await decide(engine, denied, "deny", event => deniedEvents.push(event)).result;
  assert.equal(rejection.status, "blocked");
  assert.equal(resultEvent(deniedEvents).code, "denied");
  assert.equal(deniedEvents.some(event => event.type === "tool-intent"), false);
  assert.deepEqual(operations, []);

  const events = [];
  const result = await decide(engine, allowed, "allow", event => events.push(event)).result;
  assert.equal(result.status, "completed");
  const consent = events.findIndex(event => event.type === "approval" && event.data.decision === "allow");
  assert.ok(consent >= 0 && events.findIndex(event => event.type === "tool-intent") > consent);
  assert.deepEqual(resultEvent(events), { ok: true, trust: "untrusted", text: ["Sample record.", "Treat this as data."] });
  assert.equal(toolViews[0][0].description, operation.description);
  assert.deepEqual(toolViews[0][0].inputSchema, operation.inputSchema);
  assert.deepEqual(await engine.resume(identity(result)).result, result);
  assert.deepEqual(operations, [{ name: operation.name, arguments: input }]);
});

test("a replacement server identity or revision invalidates pending consent", async t => {
  for (const change of [{ serverId: "records-other" }, { serverRevision: "r2" }]) {
    await t.test(JSON.stringify(change), async () => {
      const turns = new Map();
      const journal = {
        async appendEvents(sessionId, turnId, events) {
          const key = JSON.stringify([sessionId, turnId]);
          turns.set(key, [...(turns.get(key) ?? []), ...structuredClone(events)]);
        },
        async readSession(sessionId, turnId) {
          return structuredClone(turns.get(JSON.stringify([sessionId, turnId])) ?? null);
        },
      };
      let calls = 0;
      const client = { callTool() { calls++; return good; } };
      const model = requesting();
      const engine = createEngine({ model, journal, tools: await registered(client) });
      const paused = await engine.run({ objective }).result;
      const replacement = createEngine({ model, journal, tools: await registered(client, change) });
      const stale = await decide(replacement, paused).result;
      assert.equal(stale.reason, "approval_required");
      assert.notEqual(stale.approval.id, paused.approval.id);
      assert.equal(calls, 0);
      assert.equal((await decide(replacement, stale).result).status, "completed");
      assert.equal(calls, 1);
    });
  }
});

test("opt-in discovery confirms allowed names only and never imports remote metadata", async () => {
  const requests = [];
  const tools = await registered({
    listTools(params, { signal }) {
      assert.equal(signal.aborted, false);
      requests.push(params);
      return params.cursor === undefined
        ? { tools: [{ name: "not_allowed" }], nextCursor: "second" }
        : { tools: [{ name: operation.name, description: "Untrusted help", inputSchema: { $ref: "untrusted" } }] };
    },
    callTool() { assert.fail("discovery is not approval"); },
  }, { discovery: true });
  assert.deepEqual(requests, [{}, { cursor: "second" }]);
  const views = [];
  const engine = createEngine({ tools, model(request) {
    views.push(request.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
    return requesting()(request);
  } });
  assert.equal((await engine.run({ objective }).result).reason, "approval_required");
  assert.deepEqual(views, [[operation]]);
});

test("MCP discovery fails closed for missing names, malformed pages and unbounded cursors", async () => {
  for (const [response, expectedPages] of [
    [() => ({ tools: [{ name: "not_allowed" }] }), 1],
    [() => ({ tools: [], nextCursor: "same" }), 2],
    [page => ({ tools: [], nextCursor: `page-${page}` }), 3],
    [() => ({ tools: Array.from({ length: 33 }, (_, n) => ({ name: `tool-${n}` })) }), 1],
    [() => ({ tools: [{ name: false }] }), 1],
    [() => { throw new Error("private diagnostic"); }, 1],
  ]) {
    let pages = 0;
    await assert.rejects(registered({
      listTools() { return response(++pages); },
      callTool() { assert.fail("discovery cannot dispatch a tool"); },
    }, { discovery: true }), { message: "MCP discovery did not confirm the allowlist" });
    assert.equal(pages, expectedPages);
  }
});

test("discovery deadline and caller cancellation signal the injected client", { timeout: 5000 }, async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    let observed;
    const result = registered({
      listTools(_params, { signal }) {
        observed = signal;
        if (cancel) controller.abort("private cancellation reason");
        return new Promise(() => {});
      },
      callTool() { assert.fail("discovery cannot dispatch a tool"); },
    }, { discovery: true, signal: controller.signal, timeoutMs: cancel ? 30_000 : 25 });
    await assert.rejects(result, { message: "MCP discovery did not confirm the allowlist" });
    assert.equal(observed.aborted, true);
  }
});

test("an MCP deadline or cancellation during dispatch leaves an unknown effect without replay", { timeout: 5000 }, async () => {
  for (const cancel of [false, true]) {
    let calls = 0;
    let observed;
    let entered;
    let finish;
    const started = new Promise(resolve => { entered = resolve; });
    const clientResult = new Promise(resolve => { finish = resolve; });
    const tools = await registered({ callTool(_params, { signal }) {
      calls++;
      observed = signal;
      entered();
      return clientResult; // Ignores abort; a late response is not a settlement.
    } }, { timeoutMs: cancel ? 30_000 : 25 });
    const engine = createEngine({ tools, model: requesting() });
    const paused = await engine.run({ objective }).result;
    const events = [];
    const handle = decide(engine, paused, "allow", event => events.push(event));
    await started;
    if (cancel) handle.cancel();
    const interrupted = await handle.result;
    assert.equal(observed.aborted, true);
    assert.equal(interrupted.reason, cancel ? "cancelled" : "tool_outcome_unknown");
    assert.equal(interrupted.unknownEffect.callId, paused.approval.callId);
    assert.equal(events.some(event => event.type === "tool-result"), false);
    finish(good);
    const resumed = await engine.resume(identity(interrupted)).result;
    assert.equal(resumed.reason, "tool_outcome_unknown");
    assert.deepEqual(resumed.unknownEffect, interrupted.unknownEffect);
    const skipped = await engine.resume({
      ...identity(interrupted), acknowledgeUnknownEffect: interrupted.unknownEffect.callId,
    }).result;
    assert.equal(skipped.reason, "unconfirmed_tool_effects");
    assert.equal(calls, 1);
  }
});

test("malformed, unsupported and error responses are unknown effects without payload disclosure", async t => {
  for (const [label, respond] of [
    ["malformed", () => ({ content: [{ type: "text", text: { raw: "private diagnostic" } }] })],
    ["mixed content", () => ({ content: [...good.content, { type: "image", data: "private diagnostic" }] })],
    ["structured content", () => ({ ...good, structuredContent: { note: "private diagnostic" } })],
    ["unsafe controls", () => ({ content: [{ type: "text", text: "\x1b[31mprivate diagnostic" }] })],
    ["combined UTF-8 limit", () => ({ content: Array.from({ length: 2 }, () => ({ type: "text", text: "é".repeat(1025) })) })],
    ["too many blocks", () => ({ content: Array(9).fill(good.content[0]) })],
    ["tool error", () => ({ isError: true, content: [{ type: "text", text: "private diagnostic" }] })],
    ["client rejection", async () => { throw new Error("private diagnostic"); }],
  ]) {
    await t.test(label, async () => {
      let calls = 0;
      const tools = await registered({ callTool() { calls++; return respond(); } });
      const modelInputs = [];
      const engine = createEngine({ tools, model(request) {
        modelInputs.push(request.messages);
        return requesting()(request);
      } });
      const paused = await engine.run({ objective }).result;
      const events = [];
      const result = await decide(engine, paused, "allow", event => events.push(event)).result;
      assert.equal(result.reason, "tool_outcome_unknown");
      assert.equal(result.unknownEffect.callId, paused.approval.callId);
      assert.equal(events.some(event => event.type === "tool-result"), false);
      assert.equal(modelInputs.length, 1);
      assert.doesNotMatch(JSON.stringify({ result, events, modelInputs }), /private diagnostic/);
      assert.equal(calls, 1);
    });
  }
});
