import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { codingOrchestration } from "../build/host/coding-orchestration.js";
import { Conversation } from "../build/terminal/conversation.js";
import { createFileOrchestrationJournal } from "../build/runtime/orchestration-journal.js";

const task = (id, dependsOn = [], toolNames = []) => ({
  id, objective: `Inspect fixture for ${id}`, dependsOn, toolNames, capabilities: ["read"], resourceIds: [],
  acceptance: [`Report ${id} with evidence`],
});
const reply = value => Response.json({
  message: { content: typeof value === "string" ? value : JSON.stringify(value) }, done: true,
  prompt_eval_count: 7, eval_count: 3,
});
const tool = (name, args) => Response.json({
  // This completion deliberately omits provider usage, so it counts only as a model operation.
  message: { tool_calls: [{ function: { name, arguments: args } }] }, done: true,
});
const choice = (ui, pattern) => {
  const found = ui.sheet?.choices?.find(({ label }) => pattern.test(label));
  assert.ok(found, `Missing choice ${pattern} in ${ui.sheet?.title}`);
  return found.choose();
};
async function until(predicate, label) {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) await sleep(10);
  assert.ok(predicate(), label);
}
async function fixture(t, respond, tested = ["read"]) {
  const root = await mkdtemp(join(tmpdir(), "vain-runtime-tui-"));
  const workspace = join(await realpath(root), "workspace"), state = join(await realpath(root), "state");
  await Promise.all([mkdir(workspace), mkdir(state, { mode: 0o700 })]);
  await writeFile(join(workspace, "README.md"), "Synthetic workspace evidence.\n");
  await writeFile(join(state, "config.json"), JSON.stringify({
    models: [{ key: "fixture", runtime: "ollama", model: "fixture", contextTokens: 32768,
      reserveTokens: 2048, tested, evidence: "synthetic task validation" }],
  }), { mode: 0o600 });
  const clients = [];
  t.after(async () => {
    for (const ui of clients) await ui.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url) === "http://127.0.0.1:11434/api/tags") {
      return Response.json({ models: [{ name: "fixture", size: 1024, digest: "a".repeat(64) }] });
    }
    assert.equal(String(url), "http://127.0.0.1:11434/api/chat");
    const body = JSON.parse(init.body);
    calls.push(body);
    return respond(body, init.signal);
  });
  const open = async () => {
    const ui = new Conversation(workspace, state, undefined, "fixture");
    clients.push(ui);
    await ui.open();
    ui.modes("plan");
    return ui;
  };
  return { open, calls, state, workspace };
}
const messageText = body => body.messages.map(message => message.content).join("\n");
const planning = body => messageText(body).includes("Each acceptance criterion must be independently checkable");
const proposing = body => messageText(body).includes("Do not include an ID or version");

test("lazy orchestration leaves ordinary flow alone and displays real direct evidence without agents", async t => {
  const { promise: inspected, resolve: releaseInspection } = Promise.withResolvers();
  const { open, calls, state } = await fixture(t, async (body, signal) => {
    const text = messageText(body);
    if (planning(body)) return reply({ kind: "direct", tasks: [task("inspect", [], ["read"])] });
    if (text.includes("Report inspect with evidence")) {
      assert.deepEqual(body.tools.map(item => item.function.name), ["read"]);
      if (!body.messages.some(message => message.role === "tool")) return tool("read", { path: "README.md" });
      assert.match(text, /Synthetic workspace evidence/);
      await Promise.race([inspected, sleep(5000, undefined, { signal })]);
      return reply("Read README.md: synthetic workspace evidence.");
    }
    return reply("Ordinary answer.");
  });
  const ui = await open();
  assert.equal(calls.length, 0);
  await assert.rejects(stat(join(state, "orchestration")), { code: "ENOENT" });
  assert.ok(ui.send("Explain this fixture locally"));
  await until(() => ui.transcript.rows.some(row => row.text === "Ordinary answer."), "ordinary answer");
  const ordinarySession = ui.session;
  await ui.orchestrate("Inspect README.md in the workspace");
  await until(() => /Orchestration · running · inspect/.test(ui.feedback), "active runtime task");
  await ui.orchestrate();
  await choice(ui, /Plan and active task/);
  assert.match(ui.sheet.detail(), /Active task: inspect/);
  releaseInspection();
  ui.dismiss();
  await until(() => ui.state === "idle" && /Orchestration · completed/.test(ui.feedback), "orchestration finished");
  assert.notEqual(ui.session, ordinarySession);
  assert.ok(ui.transcript.rows.every(row => row.text !== "Ordinary answer."));
  await ui.orchestrate();
  await choice(ui, /Plan and active task/);
  assert.match(ui.sheet.detail(), /inspect · completed/);
  ui.sheet.back();
  await choice(ui, /^Agents$/);
  assert.match(ui.sheet.detail(), /No delegated agents recorded/);
  ui.sheet.back();
  await choice(ui, /^Evidence$/);
  assert.match(ui.sheet.detail(), /README\.md[\s\S]*Synthetic workspace evidence/);
  ui.sheet.back();
  await choice(ui, /^Consumption$/);
  const consumption = ui.sheet.detail();
  assert.match(consumption, /Model operations: 3 \/ /);
  assert.match(consumption, /^Reported model rounds \/ reservations: 2 \/ 3$/m);
  // Only the planning reply and the final task reply report tokens; the ordinary turn is a separate session.
  assert.match(consumption, /^Reported tokens in \(planning and tasks\): 14$/m);
  assert.match(consumption, /^Reported tokens out \(planning and tasks\): 6$/m);
});

test("coding host projects unique reported rounds and subtotals from current and legacy journals", async t => {
  const state = await mkdtemp(join(tmpdir(), "vain-runtime-usage-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const workspace = join(state, "fixture-workspace");
  const profile = "local";
  const runId = "usage-fixture";
  const consumerId = createHash("sha256").update(JSON.stringify([workspace, profile])).digest("hex");
  const key = { consumerId, runId };
  const journal = createFileOrchestrationJournal(join(state, "orchestration"));
  const host = codingOrchestration(state, workspace, profile);
  const attempt = (turnId, rounds, input, output) => ({
    status: "completed", attempts: [{ turnId, result: { rounds, usage: { reportedRounds: 1, input, output } } }],
  });
  const retained = attempt("retained-turn", 2, 7, 3);
  const planning = { turnId: "planning-turn", input: 13, output: 7 };
  const legacy = {
    version: 1, consumerId, runId, status: "completed", reason: "Synthetic checkpoint", objective: "Inspect usage",
    used: { model: 5, tool: 0, verification: 2 }, limits: { model: 10, tool: 0, verification: 4, maxAgents: 4 },
    allocatedAgents: 0, tasks: { retained },
  };
  const entry = await journal.commit(key, null, {
    ...legacy,
    structuredUsage: [planning, planning],
    superseded: [{ tasks: { retained, archived: attempt("archived-turn", 1, 11, 5) } }],
  });
  const reported = async () => (await host.status(runId)).usage.filter(({ label }) => label.startsWith("Reported "));
  assert.deepEqual(await reported(), [
    { label: "Reported model rounds / reservations", value: "3 / 5" },
    { label: "Reported tokens in (planning and tasks)", value: 31 },
    { label: "Reported tokens out (planning and tasks)", value: 15 },
  ]);
  const older = await journal.commit(key, entry.revision, legacy);
  assert.deepEqual(await reported(), [
    { label: "Reported model rounds / reservations", value: "1 / 5" },
    { label: "Reported tokens in (planning and tasks)", value: 7 },
    { label: "Reported tokens out (planning and tasks)", value: 3 },
  ]);
  await journal.commit(key, older.revision, { ...legacy, tasks: {} });
  assert.deepEqual(await reported(), [{ label: "Reported model rounds / reservations", value: "0 / 5" }]);
});

test("a delegated plan persists its exact approval and resumes after reopening the session", async t => {
  const { open } = await fixture(t, body => {
    if (planning(body)) return reply({ kind: "delegate", tasks: [task("one"), task("two", ["one"])] });
    if (proposing(body)) return reply({ instructions: "Inspect only.", capabilities: ["read"], tools: [], model: {},
      budget: { modelRounds: 2, toolCalls: 0, timeoutMs: 20000 } });
    return reply(messageText(body).includes("Report two with evidence") ? "Report two." : "Report one.");
  });
  const first = await open();
  await first.orchestrate("Inspect both synthetic scenarios");
  await until(() => first.state === "idle" && /Orchestration · blocked/.test(first.feedback), "pending approval");
  const id = first.session;
  await first.shutdown();
  const resumed = await open();
  await resumed.sessions();
  await choice(resumed, new RegExp(id));
  await until(() => resumed.session === id, "selected orchestration");
  resumed.resume();
  await until(() => resumed.decision?.title.includes("temporary agent for one"), "first approval");
  resumed.decision.yes();
  await until(() => resumed.state === "idle" && !resumed.decision, "second task stopped for approval");
  resumed.resume();
  await until(() => resumed.decision?.title.includes("temporary agent for two"), "second approval");
  resumed.decision.yes();
  await until(() => resumed.state === "idle" && /Orchestration · completed/.test(resumed.feedback), "resumed and verified");
  await resumed.orchestrate();
  await choice(resumed, /^Agents$/);
  assert.match(resumed.sheet.detail(), /one · .* v1 · created[\s\S]*two · .* v1 · created/);
  resumed.sheet.back();
  await choice(resumed, /Status and result/);
  assert.match(resumed.sheet.detail(), /Report one\.[\s\S]*Report two\./);
});

test("cancellation during planning stops task execution and supports explicit resume", async t => {
  let resume = false;
  const { open, calls } = await fixture(t, async (body, signal) => {
    if (!resume) {
      assert.ok(planning(body));
      await sleep(5000, undefined, { signal });
      assert.fail("Planning should have been cancelled");
    }
    return planning(body) ? reply({ kind: "direct", tasks: [task("after-resume")] }) : reply("Resumed result.");
  });
  const ui = await open();
  await ui.orchestrate("Inspect the synthetic workspace");
  await until(() => calls.length === 1, "planning inference");
  assert.equal(ui.interrupt(), true);
  await until(() => ui.state === "idle" && /Orchestration · cancelled/.test(ui.feedback), "cancelled checkpoint");
  assert.equal(calls.length, 1);
  const id = ui.session;
  await ui.orchestrate();
  resume = true;
  await choice(ui, /Resume orchestration/);
  await until(() => ui.state === "idle" && /Orchestration · completed/.test(ui.feedback), "resumed checkpoint completed");
  assert.equal(ui.session, id);
  assert.equal(calls.length, 3);
});

test("interrupted worker recovery requires confirmation and denial preserves the exact checkpoint", async t => {
  let resume = false;
  const { open, calls, state, workspace } = await fixture(t, async (body, signal) => {
    if (resume) return planning(body) ? reply({ kind: "direct", tasks: [task("recovered")] }) : reply("Recovered result.");
    assert.ok(planning(body));
    await sleep(5000, undefined, { signal });
    assert.fail("Planning should have been cancelled");
  });
  const ui = await open();
  await ui.orchestrate("Inspect interrupted workspace planning");
  await until(() => calls.length === 1, "initial planning");
  assert.equal(ui.interrupt(), true);
  await until(() => ui.state === "idle" && /Orchestration · cancelled/.test(ui.feedback), "cancelled checkpoint");

  // Simulate a process that stopped mid-planning without releasing its durable runtime claim.
  const journal = createFileOrchestrationJournal(join(state, "orchestration"));
  const key = { consumerId: createHash("sha256").update(JSON.stringify([workspace, "local"])).digest("hex"), runId: ui.session };
  const settled = await journal.read(key);
  const interrupted = await journal.commit(key, settled.revision, { ...settled.value, status: "planning", worker: randomUUID() });
  await ui.shutdown();

  const reopened = await open();
  await reopened.sessions();
  await choice(reopened, new RegExp(key.runId));
  await until(() => reopened.session === key.runId, "interrupted orchestration selected");
  reopened.resume();
  await until(() => /previous orchestration host has stopped/.test(reopened.decision?.title ?? ""), "explicit recovery prompt");
  assert.match(reopened.decision.detail, /unknown outcome are not replayed/);
  assert.equal(calls.length, 1, "no model operation before confirmation");
  reopened.decision.no();
  await until(() => reopened.state === "idle" && /checkpoint is unchanged/.test(reopened.feedback), "refusal leaves recovery pending");
  assert.deepEqual(await journal.read(key), interrupted);
  assert.equal(calls.length, 1, "no new model operation after denial");

  reopened.resume();
  await until(() => /previous orchestration host has stopped/.test(reopened.decision?.title ?? ""), "recovery requires fresh confirmation");
  resume = true;
  reopened.decision.yes();
  await until(() => reopened.state === "idle" && /Orchestration · completed/.test(reopened.feedback), "confirmed recovery finished");
  assert.equal(reopened.session, key.runId);
  assert.equal(calls.length, 3);
});

test("discovery and unrelated validation do not make a pinned model eligible for orchestration", async t => {
  const { open, calls, state } = await fixture(t, () => assert.fail("Ineligible model received the objective"), ["edit"]);
  const ui = await open();
  await ui.orchestrate("Inspect the synthetic workspace");
  await until(() => ui.state === "idle" && /Pinned model fixture cannot run/.test(ui.feedback), "ineligible pin rejected");
  assert.equal(ui.session, undefined);
  assert.equal(calls.length, 0);
  await assert.rejects(stat(join(state, "orchestration")), { code: "ENOENT" });
});

test("clarification continues the original plan and rejecting agent creation never starts the task", async t => {
  const { open, calls } = await fixture(t, body => {
    if (planning(body)) {
      if (!messageText(body).includes("Synthetic option A")) return reply({ kind: "clarify", question: "Which fixture?" });
      return reply({ kind: "delegate", tasks: [task("must-not-start")] });
    }
    if (proposing(body)) return reply({ instructions: "Inspect only.", capabilities: ["read"], tools: [], model: {},
      budget: { modelRounds: 2, toolCalls: 0, timeoutMs: 20000 } });
    assert.fail("Task began after agent creation was denied");
  });
  const ui = await open();
  await ui.orchestrate("Inspect the fixture");
  await until(() => ui.state === "idle" && /Orchestration · clarification/.test(ui.feedback), "clarification needed");
  const id = ui.session;
  ui.resume();
  assert.match(ui.sheet.title, /Which fixture/);
  await ui.sheet.prompt("Synthetic option A");
  await until(() => ui.state === "idle" && /Orchestration · blocked/.test(ui.feedback), "agent approval needed");
  ui.resume();
  await until(() => ui.decision?.title.includes("temporary agent"), "pending agent approval presented");
  ui.decision.no();
  await until(() => ui.state === "idle" && /Orchestration · failed/.test(ui.feedback), "rejection settled");
  assert.equal(ui.session, id);
  assert.equal(calls.length, 3);
});
