import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { once } from "node:events";
import { openDailyApplication } from "../build/host/daily-application.js";
import { Conversation } from "../build/terminal/conversation.js";

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-onboarding-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), state = join(root, "state");
  await mkdir(workspace);
  return { workspace, state };
}

const digest = "a".repeat(64);
const frames = (...events) => new Response(events.map((event) => JSON.stringify(event)).join("\n") + "\n");
const tag = (name, overrides) => ({ name, digest, size: 5_000_000_000, ...overrides });

test("a fresh workspace selects an installed Ollama model without a config or profile binding", async (t) => {
  const { workspace, state } = await fixture(t);
  const signal = AbortSignal.timeout(10000);
  const ui = new Conversation(workspace, state);
  t.after(() => ui.shutdown());
  const requests = [];
  let changed = false;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, "http://127.0.0.1:11434");
    assert.equal(init.redirect, "error");
    requests.push(`${init.method ?? "GET"} ${url.pathname}`);
    if (url.pathname === "/api/tags") {
      return Response.json({ models: [
        tag("local-model:latest", changed ? { digest: "b".repeat(64) } : {}),
        tag("alias-cloud"), tag("remote-alias", { remote_host: "https://example.invalid" }),
        tag("remote-model", { remote_model: "some-model" }), tag("metadata-only", { size: 0 }),
        tag("bad-digest", { digest: "not-a-digest" }), tag("\u001b[0m"),
      ] });
    }
    assert.equal(url.pathname, "/api/chat");
    const payload = JSON.parse(init.body);
    assert.equal(payload.model, "local-model:latest");
    assert.equal(payload.options.num_ctx, 8192);
    assert.deepEqual(payload.tools.map(({ function: tool }) => tool.name), ["read", "search"],
      "the inferred Ask mode does not advertise write or command tools");
    return frames({ message: { content: "Local answer." }, done: false }, { done: true, done_reason: "stop" });
  });

  await ui.open();
  assert.equal(ui.client.kind, "local");
  assert.deepEqual(requests, [], "opening the composer does not discover models");
  await assert.rejects(ui.client.addons(), /explicit profile/);
  await assert.rejects(ui.client.login(), /requires allowRemoteInference and openAIHostId/);
  await ui.models();
  assert.deepEqual(requests, ["GET /api/tags"]);
  const choices = ui.sheet.choices;
  assert.equal(choices.length, 2, "only Auto and the confirmed local artifact");
  assert.match(choices[1].label, /local-model:latest.*tool support unverified/);
  await choices[1].choose();
  assert.equal(ui.pinLabel, "local-model:latest");
  const input = { instruction: "Explain the fixture." };
  await assert.rejects(ui.client.run(input, undefined, undefined, signal, () => {}), /select this unverified local model explicitly/);
  let route;
  const result = await ui.client.run(input, undefined, ui.pin, signal, (value) => { route = value; });
  assert.equal(result.status, "completed");
  assert.equal(result.answer, "Local answer.");
  assert.match(route.reason, /unverified tool support/);
  assert.deepEqual((await ui.client.listSessions()).map(({ sessionId }) => sessionId), [route.session]);
  changed = true;
  await assert.rejects(ui.client.run(input, route.session, ui.pin, signal, () => {}), /digest changed/);
  assert.deepEqual(requests, ["GET /api/tags", "GET /api/tags", "POST /api/chat", "GET /api/tags"]);
  assert(!(await readdir(state)).some((name) => name === "config.json" || name.startsWith("profile-")));
});

test("local commands need restricted approval, and explicit binding never adopts the local session", async (t) => {
  const { workspace, state } = await fixture(t);
  const signal = AbortSignal.timeout(10000);
  await mkdir(state, { mode: 0o700 });
  await writeFile(join(state, "config.json"), JSON.stringify({
    models: [{ key: "local", runtime: "ollama", model: "fixture:latest", evidence: "synthetic",
      tested: ["read", "edit", "run"], contextTokens: 32768, reserveTokens: 2048 },
      { key: "cloud", runtime: "openai", model: "remote", evidence: "synthetic",
        tested: ["read"], contextTokens: 32768, reserveTokens: 2048 }],
    profiles: { personal: { allowRemoteInference: true, openAIHostId: "urn:uuid:fab46612-d026-40f2-8373-9bc5a64353d4" },
      work: { commands: "disabled" } },
  }));
  const ui = new Conversation(workspace, state);
  t.after(() => ui.shutdown());
  let posts = 0;
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    assert.equal(url.origin, "http://127.0.0.1:11434");
    if (url.pathname === "/api/tags") return Response.json({ models: [tag("fixture:latest")] });
    assert.equal(url.pathname, "/api/chat");
    if (++posts === 1) return frames({ message: { tool_calls: [{ function: { name: "run",
      arguments: { command: "node", args: ["--version"] } } }] }, done: true });
    return frames({ message: { content: "I did not run the command." }, done: true });
  });
  await ui.open();
  const local = ui.client;
  await assert.rejects(local.run({ instruction: "Inspect." }, undefined, "cloud", signal, () => {}), /profile disallows cloud/);
  let approval, id;
  const result = await local.run({
    instruction: "Run the command.", approve(request) { approval = request; return "deny"; },
  }, undefined, "local", signal, (route) => { id = route.session; });
  assert.equal(approval.target.mode, "restricted");
  assert.notEqual(result.status, "completed", "a denied command must not be reported as completed");
  assert.deepEqual((await local.listSessions()).map(({ sessionId }) => sessionId), [id]);
  ui.session = id;
  await ui.profiles();
  await ui.sheet.choices.find(({ label }) => label === "Use work profile").choose();
  assert.equal(ui.client.kind, "work");
  assert.equal(ui.session, undefined);
  assert.deepEqual(await ui.client.listSessions(), []);
  await assert.rejects(ui.bind("personal"), /already bound/);
  const reopened = await openDailyApplication(workspace, state);
  assert.equal(reopened.client.kind, "work");
  assert.equal(reopened.client.inspection().inspect("tools").value.tools.find(({ id }) => id === "run").access, "blocked");
  await reopened.client.close();
});

test("a trial rejected by Ollama points to /models without exposing the response or retrying", async (t) => {
  const { workspace, state } = await fixture(t);
  const ui = new Conversation(workspace, state);
  t.after(() => ui.shutdown());
  let posts = 0;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, "http://127.0.0.1:11434");
    if (url.pathname === "/api/tags") return Response.json({ models: [tag("trial:latest")] });
    assert.equal(init.method, "POST");
    posts++;
    return new Response("synthetic-private-diagnostic", { status: 400 });
  });
  await ui.models();
  await ui.sheet.choices.find(({ label }) => label.includes("trial:latest")).choose();
  assert(ui.send("Inspect src/example.ts and run the test suite."));
  const changes = new EventTarget();
  const unsubscribe = ui.subscribe(() => changes.dispatchEvent(new Event("change")));
  const deadline = AbortSignal.timeout(5000);
  try {
    while (!ui.notice.includes("failed · ollama_request_rejected")) {
      await once(changes, "change", { signal: deadline });
    }
    assert.match(ui.feedback, /tool-capable model in \/models/);
    assert.equal(ui.feedbackTone, "error");
    assert.equal(posts, 1);
    const page = await ui.client.historyPage(ui.session);
    assert.doesNotMatch(JSON.stringify(page), /synthetic-private-diagnostic/);
  } finally { unsubscribe(); }
});
