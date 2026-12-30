import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEngine } from "../build/runtime/engine.js";
import { validateRunEvent } from "../build/sdk/index.js";

const objectSchema = { type: "object", properties: {}, additionalProperties: false };
const effectTool = execute => ({
  name: "publish", description: "Publish a synthetic record", inputSchema: objectSchema,
  permissions: ["records:publish"], effect: "external", execute,
});
const publishModel = ({ messages }) => messages.some(message => message.role === "tool")
  ? { text: "See the observed outcome." }
  : { calls: [{ name: "publish", input: {} }] };
const identity = ({ sessionId, turnId }) => ({ sessionId, turnId });

async function fileJournal(t) {
  const dir = await mkdtemp(join(tmpdir(), "vain-runtime-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "events.json");
  return () => {
    const read = async () => {
      try { return JSON.parse(await readFile(file, "utf8")); }
      catch (error) { if (error.code === "ENOENT") return {}; throw error; }
    };
    return {
      async appendEvents(sessionId, turnId, events) {
        const all = await read();
        const key = JSON.stringify([sessionId, turnId]);
        (all[key] ??= []).push(...events);
        await writeFile(`${file}.next`, JSON.stringify(all));
        await rename(`${file}.next`, file);
      },
      async readSession(sessionId, turnId) { return (await read())[JSON.stringify([sessionId, turnId])] ?? null; },
    };
  };
}

test("a no-TTY program analyses memory documents and verifies observed evidence", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "vain-runtime-consumer-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const module = new URL("../build/runtime/engine.js", import.meta.url).href;
  const sdk = new URL("../build/sdk/index.js", import.meta.url).href;
  const program = `
    import assert from "node:assert/strict";
    import { createEngine } from ${JSON.stringify(module)};
    import { validateRunEvent } from ${JSON.stringify(sdk)};
    assert.ok(!process.stdin.isTTY && !process.stdout.isTTY && !process.stderr.isTTY);
    const resources = { memo: { title: "Manifest", lines: ["Red: 4", "Blue: 7"] } };
    const stages = [], committed = [];
    const tools = [{
      name: "find_document", description: "Look up a supplied document",
      effect: "read", permissions: [],
      inputSchema: { type: "object", properties: { id: { type: "string" } },
        required: ["id"], additionalProperties: false },
      execute({ id }, { resources, callId }) {
        assert.ok(callId);
        return { ok: true, id, lines: resources[id].lines };
      },
    }];
    const verify = ({ answer, resources, events }) => {
      const observed = events.find(event => event.type === "tool-result");
      const credible = observed && JSON.parse(observed.data.result).lines?.[1] === resources.memo.lines[1];
      return { ok: !!credible && answer === "memo:2 Blue: 7",
        reason: credible ? "checked document reference" : "missing independent evidence",
        ...(credible && { evidence: { id: "memo", line: 2, callId: observed.callId } }) };
    };
    const engine = createEngine({
      tools, verify, hooks: { reserve({ kind }) { stages.push(kind); return true; } },
      model(request) {
        assert.equal(request.resources.memo.title, "Manifest");
        assert.deepEqual(request.tools.map(tool => tool.name), ["find_document"]);
        assert.doesNotMatch(request.messages[0].text, /workspace|terminal coding/i);
        const result = request.messages.find(message => message.role === "tool");
        if (!result) return { calls: [{ name: "find_document", input: { id: "memo" } }] };
        const call = request.messages.find(message => message.role === "assistant").calls[0];
        assert.equal(call.callId, result.callId);
        assert.deepEqual(call.input, { id: "memo" });
        return { text: "memo:2 " + result.result.lines[1], usage: { input: 5, output: 2 } };
      },
    });
    const handle = engine.run({ objective: "Report the second line with a citation", resources,
      onEvent(event) { committed.push(event); } });
    const result = await handle.result;
    assert.equal(result.status, "completed");
    assert.equal(result.answer, "memo:2 Blue: 7");
    assert.equal(result.verification.ok, true);
    assert.deepEqual(result.usage, { input: 5, output: 2, reportedRounds: 1 });
    assert.deepEqual(stages, ["model", "tool", "model", "verification"]);
    assert.equal(committed[0].type, "start");
    assert.equal(committed.at(-1).type, "complete");
    for (const event of committed) assert.equal(validateRunEvent(event), true);
    assert.deepEqual(await engine.result(handle), result);
    const fabricator = createEngine({ model: () => ({ text: result.answer }), verify });
    const fabricated = await fabricator.run({ objective: "Report with a citation", resources }).result;
    assert.equal(fabricated.status, "failed");
    assert.equal(fabricated.reason, "verification_failed");
    assert.equal(fabricated.verification.reason, "missing independent evidence");
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", program], { cwd, encoding: "utf8", timeout: 10_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

test("schema-invalid tool arguments never reach policy or execution", async () => {
  let executed = false, evaluated = false;
  const events = [];
  const engine = createEngine({
    tools: [effectTool(() => { executed = true; return { ok: true }; })],
    policy() { evaluated = true; return "allow"; },
    model: ({ messages }) => messages.some(message => message.role === "tool")
      ? { text: "Arguments did not conform to the declared schema." }
      : { calls: [{ name: "publish", input: { unexpected: true } }] },
  });
  const result = await engine.run({ objective: "Publish", onEvent: event => events.push(event) }).result;
  assert.equal(result.status, "blocked");
  assert.equal(evaluated, false);
  assert.equal(executed, false);
  assert.equal(events.some(event => event.type === "tool-intent"), false);
  assert.equal(JSON.parse(events.find(event => event.type === "tool-result").data.result).code, "invalid_arguments");
});

test("a missing approver blocks durably; exact allow and deny decisions resolve separate turns", async t => {
  const openJournal = await fileJournal(t);
  let effects = 0;
  const tool = effectTool((_input, context) => {
    effects += 1;
    assert.ok(context.callId);
    return { ok: true };
  });
  const start = createEngine({ model: publishModel, tools: [tool], journal: openJournal() });
  const allow = await start.run({ objective: "Publish the record" }).result;
  const deny = await start.run({ objective: "Publish another record" }).result;
  for (const outcome of [allow, deny]) {
    assert.equal(outcome.status, "blocked");
    assert.equal(outcome.reason, "approval_required");
    assert.equal(outcome.resumable, true);
    assert.deepEqual(outcome.approval.permissions, ["records:publish"]);
    assert.equal(outcome.approval.effect, "external");
  }
  assert.equal(effects, 0);

  const restarted = createEngine({ model: publishModel, tools: [tool], journal: openJournal() });
  assert.deepEqual(await restarted.result(identity(allow)), allow);
  const stale = await restarted.resume({ ...identity(allow), approval: { id: deny.approval.id, decision: "allow" } }).result;
  assert.equal(stale.approval.id, allow.approval.id);
  assert.equal(effects, 0);
  const accepted = await restarted.resume({ ...identity(allow), approval: { id: allow.approval.id, decision: "allow" } }).result;
  assert.equal(accepted.status, "completed");
  assert.equal(accepted.turnId, allow.turnId);
  assert.equal(accepted.rounds, 2);
  assert.equal(accepted.calls, 1);
  const rejected = await restarted.resume({ ...identity(deny), approval: { id: deny.approval.id, decision: "deny" } }).result;
  assert.equal(rejected.status, "blocked");
  assert.equal(rejected.resumable, false);
  assert.equal(rejected.approval, undefined);
  assert.deepEqual(await restarted.resume(identity(accepted)).result, accepted);
  assert.equal(effects, 1);
});

test("current policy and tool revision supersede stale consent", async t => {
  const openJournal = await fileJournal(t);
  let effects = 0;
  const old = effectTool(() => { effects++; return { ok: true }; });
  const start = createEngine({ model: publishModel, tools: [old], journal: openJournal() });
  const pending = await start.run({ objective: "Publish a record" }).result;
  const revised = { ...old, revision: "v2" };
  const restarted = createEngine({ model: publishModel, tools: [revised], journal: openJournal() });
  const newRequest = await restarted.resume({ ...identity(pending), approval: { id: pending.approval.id, decision: "allow" } }).result;
  assert.equal(newRequest.reason, "approval_required");
  assert.notEqual(newRequest.approval.id, pending.approval.id);
  let policy = "pending";
  const current = createEngine({ model: publishModel, tools: [revised], journal: openJournal(), policy: () => policy });
  const rejected = await current.resume({
    ...identity(pending), approval: { id: newRequest.approval.id, decision: "allow" },
    onEvent(event) { if (event.type === "tool-intent") policy = "deny"; },
  }).result;
  assert.equal(rejected.status, "blocked");
  assert.equal(rejected.reason, "unresolved_tool_failures");
  assert.equal(effects, 0);
});

test("cancellation interrupts an uncooperative model; resume retains the turn and resources", async t => {
  const openJournal = await fileJournal(t);
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  const engine = createEngine({ journal: openJournal(), model(request) {
    started(request.signal);
    return new Promise(() => {});
  } });
  const handle = engine.run({ objective: "Review synthetic data", resources: { memo: "in memory" } });
  const signal = await waiting;
  handle.cancel();
  const cancelled = await handle.result;
  assert.equal(signal.aborted, true);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.resumable, true);
  assert.equal(cancelled.rounds, 1);
  const restarted = createEngine({ journal: openJournal(), model: ({ resources }) => ({ text: resources.memo }) });
  const resumed = await restarted.resume(identity(handle)).result;
  assert.equal(resumed.status, "completed");
  assert.equal(resumed.answer, "in memory");
  assert.equal(resumed.turnId, handle.turnId);
  assert.equal(resumed.rounds, 2);
});

test("lost result leaves an unknown effect and resume never replays it or another mutation", async t => {
  const openJournal = await fileJournal(t);
  let effects = 0;
  const tools = [effectTool(() => { effects++; return { ok: true }; }),
    { ...effectTool(() => { effects++; return { ok: true }; }), name: "alternate_publish" }];
  const backing = openJournal();
  const interrupted = createEngine({ model: publishModel, tools, approve: () => "allow",
    journal: { ...backing, async appendEvents(sessionId, turnId, events) {
      if (events.some(event => event.type === "tool-result")) throw new Error("storage interrupted");
      await backing.appendEvents(sessionId, turnId, events);
    } },
  });
  const handle = interrupted.run({ objective: "Publish synthetic data" });
  await assert.rejects(handle.result, /journal failure: could not append turn event/);
  assert.equal(await interrupted.result(identity(handle)), null);
  assert.equal(effects, 1);
  const restarted = createEngine({ journal: openJournal(), tools, policy: () => "allow", model({ messages }) {
    const outcomes = messages.filter(message => message.role === "tool");
    assert.equal(outcomes[0]?.result.code, "outcome_unknown");
    return outcomes.length === 1 ? { calls: [{ name: "alternate_publish", input: {} }] } : { text: "Prior effect is unconfirmed." };
  } });
  const unknown = await restarted.resume(identity(handle)).result;
  assert.equal(unknown.reason, "tool_outcome_unknown");
  assert.equal(unknown.resumable, true);
  assert.equal(unknown.unknownEffect.tool, "publish");
  assert.equal(unknown.unknownEffect.effect, "external");
  assert.equal(effects, 1);
  const acknowledged = await restarted.resume({ ...identity(handle), acknowledgeUnknownEffect: unknown.unknownEffect.callId }).result;
  assert.equal(acknowledged.status, "blocked");
  assert.equal(acknowledged.resumable, false);
  assert.equal(effects, 1);
});

test("cancelling an active effect reports its unknown outcome even if the tool ignores abort", async () => {
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  const engine = createEngine({
    model: publishModel, approve: () => "allow",
    tools: [effectTool((_input, context) => { started(context); return new Promise(() => {}); })],
  });
  const handle = engine.run({ objective: "Publish synthetic data" });
  const { callId, signal } = await waiting;
  handle.cancel();
  const outcome = await handle.result;
  assert.equal(signal.aborted, true);
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.unknownEffect.callId, callId);
  assert.equal((await engine.resume(identity(handle)).result).reason, "tool_outcome_unknown");
});

test("the global budget can pause before verification without losing the candidate or repeating model work", async t => {
  const openJournal = await fileJournal(t);
  const stages = [];
  const engine = createEngine({
    journal: openJournal(), budget: { modelRounds: 1, toolCalls: 0 },
    model: () => ({ text: "candidate" }),
    verify: () => assert.fail("verification has not been reserved"),
    hooks: { reserve({ kind }) { stages.push(kind); return kind === "model"; } },
  });
  const partial = await engine.run({ objective: "Return an answer" }).result;
  assert.equal(partial.reason, "global_budget");
  assert.equal(partial.answer, "candidate");
  assert.deepEqual(stages, ["model", "verification"]);
  const missing = await createEngine({ journal: openJournal(), model: () => assert.fail("candidate already committed") })
    .resume(identity(partial)).result;
  assert.equal(missing.reason, "verifier_required");
  const resumed = await createEngine({ journal: openJournal(), model: () => assert.fail("candidate already committed"),
    verify: ({ answer }) => ({ ok: answer === "candidate", evidence: "confirmed" }),
  }).resume(identity(partial)).result;
  assert.equal(resumed.status, "completed");
  assert.equal(resumed.rounds, 1);
  assert.equal(resumed.verification.evidence, "confirmed");
});
