import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { toolActivity } from "../build/terminal/activity.js";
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

test("activity labels describe known tool operations, not speculative edits", () => {
  assert.equal(toolActivity("patch"), "is editing a file…");
  assert.equal(toolActivity("read"), "is reading a file…");
  assert.equal(toolActivity("run"), "is running a command…");
  assert.equal(toolActivity("unrecognised-tool"), undefined);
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
