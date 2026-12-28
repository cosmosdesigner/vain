import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { selectRoute, taskCapabilities } from "../build/core/routing.js";
import { createCodingApplication } from "../build/host/coding-application.js";
import { openDailyApplication } from "../build/host/daily-application.js";
import { SqliteSessionStore } from "../build/host/sqlite-session-store.js";
import { OpenAILogin } from "../build/providers/openai-login.js";
import { ScriptedProvider } from "../build/providers/scripted-provider.js";
import { edit, emptyDraft, printable, wrap } from "../build/terminal/editor.js";
import { answerLines } from "../build/terminal/answer.js";
import { operationLine } from "../build/terminal/activity.js";
import { Transcript, rowDetail } from "../build/terminal/transcript.js";
import { Conversation } from "../build/terminal/conversation.js";

const budget = { contextTokens: 32768, reserveTokens: 2048 };
const signal = new AbortController().signal;
const model = (key, tested, remote = false) => ({
  backend: remote ? "openai-responses" : "ollama-native",
  destination: remote ? "https://api.openai.com" : "http://127.0.0.1:11434", remote,
  model: { ...budget, key, model: key, tested, runtime: remote ? "openai" : "ollama", evidence: "synthetic diagnostic" },
});
async function dirs() {
  const tmp = await mkdtemp(join(tmpdir(), "vain-daily-"));
  const workspace = join(tmp, "workspace"), state = join(tmp, "state");
  await Promise.all([mkdir(workspace), mkdir(state, { mode: 0o700 })]);
  return { workspace, state };
}

test("informational feedback is not rendered as an error state", () => {
  const conversation = new Conversation("/workspace", "/state", "personal");
  conversation.setPin("fixture");
  assert.equal(conversation.feedbackTone, "info");
  assert.match(conversation.feedback, /Pinned fixture/);
  conversation.report(new Error("provider unavailable"));
  assert.equal(conversation.feedbackTone, "error");
});

test("routing is deterministic, capability/context filtered, and a pin does not fall back", async () => {
  const small = model("small", ["read"]);
  const offline = model("offline", ["read", "edit"]);
  const tight = model("tight", ["read", "edit"]);
  const edit = model("edit", ["read", "edit"]);
  const cloud = model("cloud", ["read", "edit"], true);
  const probed = [];
  const options = { candidates: [cloud, small, tight, offline, edit], required: taskCapabilities("Corrigir descrição"), signal,
    remaining: (candidate) => candidate === tight ? undefined : 55,
    availability: async (candidate) => { probed.push(candidate.model.key); return candidate === offline ? "offline" : undefined; } };
  assert.equal((await selectRoute(options)).item, edit);
  assert.deepEqual(probed, ["offline", "edit"]);
  assert.equal((await selectRoute({ ...options, candidates: [cloud, edit, offline],
    previous: { provider: offline.backend, model: offline.model.model, destination: offline.destination },
    availability: async () => undefined })).item, offline);
  await assert.rejects(selectRoute({ ...options, pin: "small" }), /not tested for edit/);
  await assert.rejects(selectRoute({ ...options, pin: "tight" }), /context does not fit/);
  assert.deepEqual(taskCapabilities("Onde é consumido?"), ["read"]);
  assert.deepEqual(taskCapabilities("Summarize the README file in one line"), ["read"]);
  assert.deepEqual(taskCapabilities("Summarise the README"), ["read"]);
  assert.deepEqual(taskCapabilities("Faz um resumo do README"), ["read"]);
  assert.deepEqual(taskCapabilities("Podes resumir o README?"), ["read"]);
  assert.deepEqual(taskCapabilities("Resuma o README"), ["read"]);
  assert.deepEqual(taskCapabilities("Summarize the README, then update it and run tests"), ["read", "edit", "run"]);
  assert.deepEqual(taskCapabilities("Continue, por favor"), ["read", "edit", "run"]);
  assert.deepEqual(taskCapabilities("Read account.ts and replace displayName with fullName"), ["read", "edit"]);
  assert.deepEqual(taskCapabilities("Inspect account.ts and rename the field"), ["read", "edit"]);
  assert.deepEqual(taskCapabilities("Adiciona locale e executa os testes."), ["read", "edit", "run"]);
  assert.deepEqual(taskCapabilities("Continue, por favor", ["read", "edit"]), ["read", "edit"]);
});

test("trusted binding persists and work never discovers remote models", async () => {
  const { workspace, state } = await dirs();
  await writeFile(join(state, "config.json"), JSON.stringify({ models: [
    { ...model("cloud", ["read"], true).model },
    { ...model("remote", ["read"]).model, endpoint: "https://example.invalid" },
  ] }));
  const daily = await openDailyApplication(workspace, state, "work");
  const fetched = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (...args) => { fetched.push(args); throw new Error("unexpected transport"); };
  try {
    assert.deepEqual((await daily.client.models(signal)).map(({ reason }) => reason),
      ["profile disallows cloud", "destination denied by profile"]);
    assert.deepEqual(fetched, []);
  } finally { globalThis.fetch = original; await daily.client.close(); }
  assert.equal((await openDailyApplication(workspace, state)).kind, "work");
  await assert.rejects(openDailyApplication(workspace, state, "personal"), /already bound/);
  await assert.rejects(openDailyApplication(workspace, join(workspace, "state")), /outside the workspace/);
});

test("routed handoff previews context before invoking a cloud transport", async () => {
  const { workspace, state } = await dirs();
  const local = new ScriptedProvider([[{ type: "delta", content: "local answer" }, { type: "complete" }]]);
  const sent = [];
  const cloud = new OpenAILogin({ load: async () => ({ hostId: "test", scopes: ["chatgpt.tokens.use.direct"] }) },
    "test", async (_input, init) => {
      sent.push(JSON.parse(init.body));
      return new Response('data: {"type":"response.output_text.delta","delta":"cloud answer"}\n\n' +
        'data: {"type":"response.completed"}\n\n');
    });
  const app = await createCodingApplication({ workspace, database: join(state, "db"), profile: { kind: "personal", allowRemoteInference: true },
    provider: local, modelBudgets: { local: budget } });
  try {
    const sessionId = await app.createSession();
    assert.equal((await app.runTurn({ sessionId, model: "local", instruction: "Confirm the fixture." })).status, "completed");
    const selection = { provider: cloud, budget, reason: "test handoff" };
    const deny = await app.runRoutedTurn({ sessionId, model: "cloud", instruction: "Review that answer.", approve: (approval) => {
      assert.equal(approval.target.destination, "https://api.openai.com");
      assert.match(JSON.stringify(approval.preview), /local answer/);
      assert.equal(sent.length, 0);
      return "deny";
    } }, selection);
    assert.equal(deny.reason, "provider_denied");
    assert.equal(sent.length, 0);
    const allow = await app.runRoutedTurn({ sessionId, model: "cloud", instruction: "Review it now.",
      approve: () => { assert.equal(sent.length, 0); return "allow"; } }, selection);
    assert.equal(allow.answer, "cloud answer");
    assert.equal(sent.length, 1);
    assert.match(sent[0].instructions, /Portable handoff/);
    assert.equal((await app.readHistory(sessionId)).findLast(({ type }) => type === "start").data.route, "test handoff");
  } finally { app.close(); }
});

test("live operations project actual approval, execution, elapsed time and results", () => {
  const transcript = new Transcript();
  const ids = { sessionId: "s", turnId: "t" };
  const event = (type, callId, data, at) =>
    transcript.append({ ...ids, id: `${type}:${callId}`, type, callId, data }, at);
  const line = () => operationLine(transcript.operations("t", 1)[0], 3500);
  event("start", undefined, { instruction: "Update and verify." });
  event("tool-call", "search", { toolName: "search", argumentsRaw: '{"path":"src","query":"AccountDto"}' });
  event("tool-intent", "search", { toolName: "search", target: { path: "src" } }, 500);
  event("tool-result", "search", { result: '{"ok":true}', target: { path: "src" } });
  assert.equal(line(), '✓ search · ok · src: "AccountDto"');
  event("tool-call", "patch", { toolName: "patch", argumentsRaw: '{"path":"src/a.ts","oldText":"old","newText":"new"}' });
  event("tool-result", "patch", { result: '{"ok":true,"changed":true,"diff":{"before":"old\\n","after":"new\\nmore\\n"}}' });
  assert.equal(line(), "✓ patch · +2 −1 · src/a.ts");
  event("tool-call", "command", { toolName: "run", argumentsRaw: '{"command":"npm","args":["test"]}' });
  event("tool-call", "queued", { toolName: "read", argumentsRaw: '{"path":"src/b.ts","startLine":8,"endLine":10}' });
  assert.equal(line(), "• run · queued · npm test");
  const target = { command: "npm", args: ["test"], cwd: "/private/project" };
  const request = { ...ids, callId: "command", capabilityType: "run", target };
  event("approval", "command", { request, decision: "pending" });
  assert.equal(line(), "? run · awaiting approval · npm test");
  event("approval", "command", { request, decision: "allow" });
  assert.equal(line(), "• run · approved · npm test");
  event("tool-intent", "command", { toolName: "run", target }, 1400);
  assert.equal(line(), "◌ run · running 2.1 s · npm test @ project");
  event("tool-output", "command", { channel: "stdout", text: "checking…\n" }, 2000);
  assert.equal(line(), "◌ run · running 2.1 s · npm test @ project");
  assert.match(rowDetail(transcript.operations("t", 1)[0]), /checking…[\s\S]*Arguments:\n\{"command":"npm"/);
  event("tool-result", "command", { result: '{"ok":false,"code":"nonzero_exit","exitCode":1,"stderr":"fixture failed"}', target });
  const failed = transcript.operations("t", 2, true);
  assert.equal(failed.length, 1);
  assert.equal(operationLine(failed[0], 3500), "× run · exit 1 · npm test @ project");
  assert.match(rowDetail(failed[0]), /stderr:\nfixture failed/);
  assert.equal(line(), "• read · queued · src/b.ts:8–10");
  assert.deepEqual(transcript.operations("different-turn", 4), []);
  assert.equal(transcript.summary(), "4 operations this turn");
});

test("a paginated approval recovers the tool name and a restored intent never implies a live command", () => {
  const transcript = new Transcript();
  const ids = { sessionId: "s", turnId: "t", callId: "command" };
  const target = { command: "node", args: ["check.mjs"], cwd: "/workspace" };
  const call = { ...ids, id: "call", type: "tool-call",
    data: { toolName: "run", argumentsRaw: '{"command":"node","args":["check.mjs"]}' } };
  const approval = { ...ids, id: "approval", type: "approval",
    data: { request: { ...ids, capabilityType: "run", target }, decision: "pending" } };
  const intent = { ...ids, id: "intent", type: "tool-intent", data: { toolName: "run", target } };
  const recovery = { ...ids, id: "recovery", type: "recovery", data: { target, resolution: "outcome_unknown" } };
  const line = () => operationLine(transcript.operations("t", 1)[0], 3500);
  transcript.prepend([approval]);
  transcript.prepend([call]);
  assert.equal(transcript.rows.length, 1);
  assert.equal(line(), "? run · awaiting approval · node check.mjs");
  transcript.append(intent, 1500);
  assert.match(line(), /running 2\.0 s/);
  transcript.append(recovery, 2000);
  assert.equal(line(), "? run · outcome unknown · node check.mjs @ workspace");
  const history = new Transcript();
  history.prepend([call, intent, { ...ids, id: "output", type: "tool-output", data: { channel: "stdout", text: "prior output" } }]);
  assert.equal(operationLine(history.operations("t", 1)[0], 3500), "? run · outcome unknown · node check.mjs @ workspace");
});

test("answer formatting wraps prose and preserves paragraphs and fenced code", () => {
  const lines = answerLines("# Heading\n\n- Two words here\n```ts\n  value()\n```\nfinal\x07 line", 11);
  assert.deepEqual(lines, [
    { text: "Heading", style: "heading" }, { text: "", style: "prose" },
    { text: "• Two words", style: "prose" }, { text: "here", style: "prose" },
    { text: "  value()", style: "code" }, { text: "final line", style: "prose" },
  ]);
  assert.equal(answerLines("unbroken-long-token", 5).map(({ text }) => text).join(""), "unbroken-long-token");
});

test("editor preserves graphemes, caret across wrap, and strips terminal controls", () => {
  let d = edit(emptyDraft, "insert", "cafe\u0301\n😃 opção");
  d = edit(edit(d, "up"), "backspace");
  assert.equal(d.text, "caf\n😃 opção");
  d = edit(d, "insert", "é");
  assert.equal(d.text.slice(0, d.cursor), "café");
  assert.equal(wrap("café", 4, 4)[1].caret, " ");
  assert.equal(wrap("😃a", 3, 2)[0].caret, "a");
  assert.equal(printable("A\x1b[2J\x07B\u202e"), "A[2JB");
});

test("transcript joins an older call with its persisted result and expands full output", () => {
  const t = new Transcript();
  const ids = { sessionId: "s", turnId: "t", callId: "c" };
  t.append({ ...ids, id: "result", type: "tool-result", data: {
    result: '{"ok":true,"changed":true}', outputRef: { id: "full", bytes: 5000 } } });
  t.prepend([{ ...ids, id: "call", type: "tool-call", data: { toolName: "patch", argumentsRaw: '{"path":"src/a.ts"}' } }]);
  assert.equal(t.rows.length, 1);
  assert.equal(t.rows[0].ref, "full");
  assert.equal(t.rows[0].id, "t:c");
  assert.match(rowDetail(t.rows[0], '{"ok":true,"diff":{"startLine":8,"before":"old","after":"new"}}'), /@@ line 8 @@\n− old\n\+ new/);
});

test("transcript expands a write creation diff like a patch", () => {
  const t = new Transcript();
  const ids = { sessionId: "s", turnId: "t", callId: "c" };
  t.append({ ...ids, id: "result", type: "tool-result", data: {
    result: '{"ok":true,"changed":true,"created":true,"verified":true}', outputRef: { id: "full", bytes: 5000 } } });
  t.prepend([{ ...ids, id: "call", type: "tool-call", data: { toolName: "write", argumentsRaw: '{"path":"notes.md","content":"# Notes"}' } }]);
  assert.equal(t.rows[0].tool, "write");
  assert.equal(t.rows[0].text, "changed");
  const detail = rowDetail(t.rows[0], '{"ok":true,"diff":{"startLine":1,"before":"","after":"# Notes"}}');
  assert.match(detail, /@@ line 1 @@/);
  assert.match(detail, /\+ # Notes/);
});

test("changes view lists write creations alongside patches, not unchanged reads", () => {
  const conversation = new Conversation("/workspace", "/state", "personal");
  const ids = { sessionId: "s", turnId: "t", callId: "w" };
  conversation.transcript.append({ ...ids, id: "call", type: "tool-call", data: { toolName: "write", argumentsRaw: '{"path":"notes.md","content":"# Notes"}' } });
  conversation.transcript.append({ ...ids, id: "result", type: "tool-result", data: { result: '{"ok":true,"changed":true,"created":true}' } });
  const r = { ...ids, callId: "r" };
  conversation.transcript.append({ ...r, id: "call2", type: "tool-call", data: { toolName: "read", argumentsRaw: '{"path":"notes.md"}' } });
  conversation.transcript.append({ ...r, id: "result2", type: "tool-result", data: { result: '{"ok":true}' } });
  conversation.tools(true);
  const labels = conversation.sheet.choices.map((choice) => choice.label);
  assert.ok(labels.some((label) => label.startsWith("write ")), JSON.stringify(labels));
  assert.ok(!labels.some((label) => label.startsWith("read ")), JSON.stringify(labels));
});

test("transcript summary counts only the most recent turn's operations", () => {
  const t = new Transcript();
  const ids = { sessionId: "s", turnId: "t", callId: "c" };
  t.append({ ...ids, id: "you", type: "start", data: { instruction: "Do a task" } });
  assert.equal(t.summary(), "");
  t.append({ ...ids, id: "call", type: "tool-call", data: { toolName: "patch", argumentsRaw: '{}' } });
  t.append({ ...ids, id: "result", type: "tool-result", data: { result: '{"ok":true,"changed":true}' } });
  assert.equal(t.summary(), "1 operation this turn");
  t.append({ ...ids, callId: "c2", id: "call2", type: "tool-call", data: { toolName: "run", argumentsRaw: '{}' } });
  t.append({ ...ids, callId: "c2", id: "result2", type: "tool-result", data: { result: '{"ok":true,"exitCode":0}' } });
  assert.equal(t.summary(), "2 operations this turn");
  // A new instruction starts a new turn; earlier operations drop out of the summary.
  t.append({ ...ids, turnId: "t2", callId: "c3", id: "you2", type: "start", data: { instruction: "Next" } });
  assert.equal(t.summary(), "");
});

test("turn summary reports recorded changes, exits and failures without inferring test success", () => {
  const transcript = new Transcript();
  const append = (id, type, data, callId) => transcript.append({ id, type, sessionId: "s", turnId: "t", callId, data });
  const tool = (id, name, args, result) => {
    append(`${id}:call`, "tool-call", { toolName: name, argumentsRaw: JSON.stringify(args) }, id);
    append(`${id}:result`, "tool-result", { result: JSON.stringify(result) }, id);
  };
  tool("1", "write", { path: "notes.md" }, { ok: true, changed: true, path: "notes.md" });
  tool("2", "patch", { path: "notes.md" }, { ok: true, changed: true, path: "notes.md" });
  tool("3", "patch", { path: "failed.md" }, { ok: false, code: "stale_file" });
  tool("4", "run", { command: "node", args: ["--test"] }, { ok: false, exitCode: 1 });
  tool("5", "run", { command: "other" }, { ok: false, code: "denied", exitCode: null });
  append("guide", "steering", { message: "Do not make more edits." });
  assert.equal(transcript.operations("t", 10, true).at(-1)?.resultLabel, "denied");
  const completion = { status: "blocked", reason: "unresolved_tool_failures", rounds: 2, calls: 5 };
  append("done", "complete", completion);
  assert.equal(transcript.latestTurn().partial, true);
  transcript.prepend([{ id: "start", type: "start", sessionId: "s", turnId: "t", data: { instruction: "Current turn" } }]);
  assert.deepEqual(transcript.latestTurn(), {
    ...completion, files: ["notes.md"], commands: ["node --test · exit 1", "other · denied (no exit recorded)"],
    exits: 1, failures: 3, partial: false,
  });
  transcript.append({ id: "next", type: "start", sessionId: "s", turnId: "next", data: { instruction: "Next turn" } });
  assert.equal(transcript.latestTurn(), undefined);
  const cancelled = { status: "cancelled", reason: "cancelled", rounds: 0, calls: 0 };
  transcript.append({ id: "stop", type: "complete", sessionId: "s", turnId: "next", data: cancelled });
  assert.deepEqual(transcript.latestTurn(), { ...cancelled, files: [], commands: [], exits: 0, failures: 0, partial: false });
});

test("the Tools picker shows run outcomes before long command arguments", () => {
  const ui = new Conversation(".", ".");
  const longTarget = `node ${"long-argument ".repeat(30)}`;
  ui.transcript.rows.push(
    { id: "exit", kind: "tool", tool: "run", target: longTarget, text: "failed", resultLabel: "exit 1" },
    { id: "launch", kind: "tool", tool: "run", target: longTarget, text: "failed", resultLabel: "failed", resultCode: "launch_error" },
  );
  ui.tools(false);
  assert.match(ui.sheet.choices[0].label, /^run · failed · launch_error · node/);
  assert.match(ui.sheet.choices[1].label, /^run · exit 1 · node/);
});

test("session picker groups recent sessions and shows bounded metadata instead of instructions", async (t) => {
  const { workspace, state } = await dirs();
  const store = new SqliteSessionStore(join(state, "sessions.sqlite"), { workspace: await realpath(workspace), profile: "personal" });
  t.after(async () => { store.close(); await rm(dirname(state), { recursive: true, force: true }); });
  const seed = (sessionId, model, status) => store.withWriter(sessionId, true, async () => {
    if (!model) return;
    const ids = { sessionId, turnId: `${sessionId}-turn` };
    await store.appendEvents(sessionId, ids.turnId, [
      { ...ids, id: `${sessionId}-start`, type: "start", data: { instruction: "private synthetic fixture", model } },
      ...(status ? [{ ...ids, id: `${sessionId}-done`, type: "complete", data: { status, reason: "fixture" } }] : []),
    ]);
  });
  await seed("saved-older", "alpha", "completed");
  await seed("pending-older", "beta");
  await seed("pending-newer", "gamma");
  await seed("saved-newer", "delta", "cancelled");
  await seed("empty");
  const ui = new Conversation(workspace, state, "personal");
  ui.opening = Promise.resolve();
  ui.client = { listSessions: () => store.listSessions() };
  ui.session = "saved-newer";
  await ui.sessions();
  assert.deepEqual(ui.sheet.choices.map(({ label }) => label), [
    "New conversation", "Unfinished · gamma · pending-newer", "Unfinished · beta · pending-older",
    "Saved · current · delta · cancelled · saved-newer", "Saved · alpha · completed · saved-older", "Empty · empty",
  ]);
});

test("saved response rejoins a fence and a word split at the 160-event page boundary", async () => {
  const { workspace, state } = await dirs();
  const store = new SqliteSessionStore(join(state, "sessions.sqlite"), { workspace: await realpath(workspace), profile: "personal" });
  const sessionId = "paged", turnId = "response";
  const ids = { sessionId, turnId };
  const chunks = ["```txt\n", "  pre", "fix\n# literal\n", ...Array(157).fill("a"), "\n```\nLast line"];
  try {
    await store.withWriter(sessionId, true, () => store.appendEvents(sessionId, turnId, [
      { ...ids, id: "start", type: "start", data: { instruction: "Read a fixture" } },
      { ...ids, id: "round", type: "model-round", data: { round: 1 } },
      ...chunks.map((delta, i) => ({ ...ids, id: `delta-${i}`, type: "delta", data: { delta } })),
      { ...ids, id: "complete", type: "complete", data: { status: "completed", reason: "final_answer" } },
    ]));
    const t = new Transcript();
    const latest = store.readHistoryPage(sessionId);
    assert.ok(latest.before);
    t.prepend(latest.events);
    assert.equal(t.leadingDeltaId, "delta-2");
    t.prepend(store.readHistoryPage(sessionId, latest.before).events);
    assert.equal(t.leadingDeltaId, undefined);
    const answers = t.rows.filter(({ kind }) => kind === "vain");
    assert.deepEqual(answers.map(({ id, text }) => [id, text]), [["delta-2", chunks.join("")]]);
    assert.deepEqual(answerLines(answers[0].text, 40).slice(0, 2), [
      { text: "  prefix", style: "code" }, { text: "# literal", style: "code" },
    ]);
  } finally { store.close(); }
});

test("Markdown styles survive wrapping without interpreting code or partial delimiters", () => {
  const [nested] = answerLines("**A `**B**` C**", 80);
  const [adjacent] = answerLines("_a_`x`_y_", 80);
  assert.equal(adjacent.text, "axy");
  assert.deepEqual(adjacent.spans, [
    { text: "a", mark: "italic" }, { text: "x", mark: "code" }, { text: "y", mark: "italic" },
  ]);
  assert.equal(nested.text, "A **B** C");
  assert.deepEqual(nested.spans, [
    { text: "A ", mark: "bold" }, { text: "**B**", mark: "code" }, { text: " C", mark: "bold" },
  ]);
  const lines = answerLines("**one two**", 4);
  assert.deepEqual(lines.map(l => l.spans), [[{ text: "one", mark: "bold" }], [{ text: "two", mark: "bold" }]]);
  const [quote, literal, partial] = answerLines("> *a* `**b**` ~~c~~ [docs](https://example.org)\n```\n**code**\n```\ngit_branch_name **pending", 80);
  assert.equal(quote.style, "quote");
  assert.equal(quote.text, "│ a **b** c docs (https://example.org)");
  assert.deepEqual(quote.spans.map(s => s.mark).filter(Boolean), ["italic", "code", "strike", "link"]);
  assert.deepEqual(literal, { text: "**code**", style: "code" });
  assert.equal(partial.text, "git_branch_name **pending");
});

test("a conflicting session writer does not lose the unjournaled instruction", async () => {
  const { workspace, state } = await dirs();
  const methods = [];
  const server = createServer((req, res) => {
    methods.push(req.method);
    res.end('{"models":[{"name":"fixture"}]}');
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await writeFile(join(state, "config.json"), JSON.stringify({ models: [{
    ...model("fixture", ["read"]).model, endpoint: `http://127.0.0.1:${port}`,
  }] }));
  const conversation = new Conversation(workspace, state, "personal");
  const store = new SqliteSessionStore(join(state, "sessions.sqlite"), { workspace: await realpath(workspace), profile: "personal" });
  let release;
  const holding = store.withWriter("busy", true, () => new Promise((resolve) => { release = resolve; }));
  try {
    await conversation.open();
    conversation.session = "busy";
    await new Promise((resolve, reject) => {
      const cleanup = conversation.subscribe(() => {
        if (conversation.state === "idle" && /active writer/.test(conversation.notice)) {
          clearTimeout(timer);
          cleanup();
          resolve();
        }
      });
      const timer = setTimeout(() => { cleanup(); reject(new Error(conversation.notice)); }, 5000);
      assert.equal(conversation.send("Read account.ts"), true);
    });
    assert.deepEqual(conversation.queued, ["Read account.ts"]);
    assert.equal(conversation.paused, true);
    assert.deepEqual(methods, ["GET"]);
  } finally {
    release();
    await holding;
    store.close();
    await conversation.shutdown();
    server.close();
  }
});

test("reopened tool keeps journaled output before and after unknown-outcome recovery", async () => {
  const { workspace, state } = await dirs();
  const options = { workspace, database: join(state, "sessions.sqlite"), profile: { kind: "personal" },
    provider: new ScriptedProvider([[{ type: "delta", content: "Outcome acknowledged." }, { type: "complete" }]]),
    modelBudgets: { fixture: budget } };
  const app = await createCodingApplication(options);
  const sessionId = await app.createSession();
  const turnId = "interrupted", callId = "noisy";
  const target = { command: "node", args: ["noisy.mjs"], cwd: await realpath(workspace) };
  await app.store.withWriter(sessionId, false, () => app.store.appendEvents(sessionId, turnId, [
    { type: "start", sessionId, turnId, id: "start", data: { instruction: "Run an interrupted test.", workspace: target.cwd,
      profile: "personal", model: "fixture", provider: options.provider.id, destination: "in-process" } },
    { type: "model-round", sessionId, turnId, id: "round", data: { round: 1 } },
    { type: "tool-call", sessionId, turnId, callId, id: "call", data: { toolName: "run", argumentsRaw: '{"command":"node","args":["noisy.mjs"]}' } },
    { type: "tool-intent", sessionId, turnId, callId, id: "intent", data: { toolName: "run", target } },
    { type: "tool-output", sessionId, turnId, callId, id: "output", data: { channel: "stderr", text: "x".repeat(4600) + "persisted failure" } },
  ]));
  app.close();
  const inspect = async (recovered) => {
    const conversation = new Conversation(workspace, state, "personal");
    try {
      await conversation.open();
      conversation.session = sessionId;
      conversation.transcript.prepend((await conversation.client.historyPage(sessionId)).events);
      const tool = conversation.transcript.rows.find(({ kind }) => kind === "tool");
      assert.equal(tool.resultCode, recovered ? "outcome_unknown" : undefined);
      await conversation.expand(tool);
      assert.match(conversation.sheet.detail(), /persisted failure/);
      assert.equal(await conversation.client.toolOutput("other-session", turnId, callId), undefined);
    } finally { await conversation.shutdown(); }
  };
  await inspect(false);
  const restarted = await createCodingApplication(options);
  try {
    const result = await restarted.resumeTurn({ sessionId, recoverCommand: () => "skip" });
    assert.equal(result.reason, "unresolved_tool_failures");
  } finally { restarted.close(); }
  await inspect(true);
});
