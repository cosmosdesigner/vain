import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Addons } from "../build/host/addons.js";
import { createCodingApplication } from "../build/host/coding-application.js";
import { openDailyApplication } from "../build/host/daily-application.js";
import { Workspace } from "../build/host/workspace.js";
import { workspaceReferences } from "../build/host/workspace-references.js";
import { prepareCommand } from "../build/host/workspace-command.js";
import { ScriptedProvider } from "../build/providers/scripted-provider.js";
import { bundle } from "../build/sdk/bundle.js";
import { edit, PromptHistory } from "../build/terminal/editor.js";
import { rowDetail, Transcript } from "../build/terminal/transcript.js";

const model = "fixture";
const budget = { contextTokens: 32768, reserveTokens: 2048 };
const call = (name, args, callId) => ({ type: "tool-call", name, argumentsRaw: JSON.stringify(args), callId });
const end = { type: "complete" };
const answer = [{ type: "delta", content: "Recorded." }, end];
const absent = (path) => assert.rejects(readFile(path), { code: "ENOENT" });

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-daily-modes-")));
  const workspace = join(root, "workspace"), state = join(root, "state");
  await mkdir(workspace);
  await mkdir(state, { mode: 0o700 });
  await writeFile(join(workspace, "notes.txt"), "existing user change\n");
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, workspace, state };
}

for (const mode of ["ask", "plan", "review"]) test(`${mode} cannot write or run even when the caller approves everything`, async t => {
  const { workspace } = await fixture(t);
  const provider = new ScriptedProvider([[call("read", { path: "notes.txt" }, "r"),
    call("write", { path: "not-created.txt", content: "no" }, "w"),
    call("run", { command: "touch", args: ["not-run.txt"] }, "x"), end], answer]);
  const app = await createCodingApplication({ workspace, profile: { kind: "personal" }, provider });
  const result = await app.runTurn({ mode, instruction: "Inspect this fixture.", sessionId: mode, model,
    approve: () => assert.fail("Mode denial must precede approvals") });
  const events = await app.store.readSession(mode, result.turnId);
  assert.equal(events.find(event => event.type === "start").data.mode, mode);
  assert.deepEqual(provider.requests[0].tools.map(tool => tool.name), ["read", "search"]);
  const results = new Map(events.filter(event => event.type === "tool-result").map(event => [event.callId, JSON.parse(event.data.result)]));
  assert.equal(results.get("r").content, "existing user change\n");
  for (const id of ["w", "x"]) assert.equal(results.get(id).ok, false);
  assert.equal(await readFile(join(workspace, "notes.txt"), "utf8"), "existing user change\n");
  await absent(join(workspace, "not-created.txt"));
  await absent(join(workspace, "not-run.txt"));
});

test("Code keeps profile approval and the actual target cwd", async t => {
  const { workspace } = await fixture(t);
  await mkdir(join(workspace, "pkg"));
  const provider = new ScriptedProvider([[call("run", { command: "npm", args: ["run", "test"], cwd: "pkg" }, "x"), end], answer]);
  const app = await createCodingApplication({ workspace, profile: { kind: "personal" }, provider });
  const approvals = [];
  await app.runTurn({ mode: "code", instruction: "Run the test script.", sessionId: "code", model, approve: request => {
    approvals.push(request);
    return "deny";
  } });
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].target.cwd, join(workspace, "pkg"));
  assert.deepEqual(approvals[0].target.args, ["run", "test"]);
});

test("durable resume takes mode from the journal, not from caller input", async t => {
  const { root, workspace } = await fixture(t);
  const database = join(root, "sessions.sqlite");
  const initial = await createCodingApplication({
    workspace, database, modelBudgets: { [model]: budget }, profile: { kind: "personal" }, provider: new ScriptedProvider([answer]),
  });
  const first = await initial.runTurn({ mode: "review", sessionId: "before", model, instruction: "Review the fixture." });
  const stored = (await initial.readHistory("before")).find(event => event.type === "start");
  assert.equal(stored.data.mode, "review");
  const sessionId = await initial.createSession();
  const turnId = randomUUID();
  await initial.store.withWriter(sessionId, false, () => initial.store.appendEvents(sessionId, turnId,
    [{ ...stored, id: randomUUID(), sessionId, turnId }]));
  initial.close();
  const provider = new ScriptedProvider([[call("write", { path: "after-resume.txt", content: "do not write" }, "w"), end], answer]);
  const reopened = await createCodingApplication({ workspace, database, profile: { kind: "personal" }, provider, modelBudgets: { [model]: budget } });
  t.after(() => reopened.close());
  const resumed = await reopened.resumeTurn({ sessionId, mode: "code", approve: () => assert.fail("Mode cannot be changed by input") });
  assert.equal(resumed.turnId, turnId);
  assert.deepEqual(provider.requests[0].tools.map(tool => tool.name), ["read", "search"]);
  await absent(join(workspace, "after-resume.txt"));
  assert.equal(first.status, "completed");
});

test("read-only add-on brokers deny storage mutation and omit process contributions", async t => {
  const { root, workspace, state } = await fixture(t);
  const host = new Addons(state, "personal", workspace);
  const contribution = name => ({ name, description: "Fixture", inputSchema: { type: "object", properties: {}, additionalProperties: false } });
  const manifest = { id: "mode-fixture", name: "Fixture", version: "1.0.0", sdkVersion: 1, capabilities: [],
    entry: "fixture.js", contributions: { tools: [contribution("store_value")], commands: [] }, services: { storage: true } };
  const archive = join(root, "mode-fixture.vain-addon");
  await writeFile(archive, bundle(manifest, `globalThis.vainAddon = {invoke(name, input, host) {
    const previous = host.storage.get("value");
    host.storage.set("value", "stored");
    return {ok:true, previous};
  }}`).archive);
  (await host.review("install", archive)).apply("allow");
  const git = (await host.catalog()).find(item => item.manifest.id === "vain-git");
  (await host.review("install", git.manifest.id, { catalog: true, digest: git.digest })).apply("deny");
  assert.ok(host.tools("code").length > 1);
  assert.deepEqual(host.tools("ask").map(tool => tool.definition.name), ["store_value"]);
  await assert.rejects(host.command("vain-git", "status", {}, undefined, () => assert.fail("Mode denial precedes approval"), "review"),
    { code: "mode_denied" });
  const provider = new ScriptedProvider([[call("store_value", {}, "s"), end], answer]);
  const app = await createCodingApplication({ workspace, profile: { kind: "personal" }, provider, addons: host });
  const scoped = await app.runTurn({ mode: "plan", sessionId: "plan", instruction: "Plan the fixture.", model });
  const result = (await app.store.readSession("plan", scoped.turnId)).find(event => event.type === "tool-result");
  assert.equal(JSON.parse(result.data.result).code, "mode_denied");
  const write = host.tools("code").find(tool => tool.definition.name === "store_value").prepare({});
  assert.deepEqual(await write.execute(new AbortController().signal, () => {}), { ok: true, previous: null });
});

test("scripts and references are resolved locally without executing scripts or opening aliases", async t => {
  const { workspace, state } = await fixture(t);
  await mkdir(join(workspace, "package with space"));
  const cwd = "package with space";
  await writeFile(join(workspace, cwd, "package.json"), JSON.stringify({
    packageManager: "pnpm@10.0.0", scripts: { test: "touch ../not-run", "--option": "false" },
  }));
  await symlink("notes.txt", join(workspace, "alias.txt"));
  const { client } = await openDailyApplication(workspace, state);
  t.after(() => client.close());
  const discovery = await client.scripts(cwd);
  assert.deepEqual(discovery.scripts, [{ name: "test", command: "pnpm", args: ["run", "test"], cwd }]);
  assert.throws(() => new Workspace(workspace).scripts("../"), { code: "outside_workspace" });
  assert.deepEqual(workspaceReferences('Review @"package with space/package.json" and @notes.txt. a@b.test').paths,
    ["package with space/package.json", "notes.txt."]);
  await assert.rejects(client.run({ instruction: "Review @alias.txt" }, undefined, undefined, new AbortController().signal,
    () => assert.fail("Unsafe references must not reach routing")), { code: "unsafe_path" });
  await absent(join(workspace, "not-run"));
});

test("an ambiguous prompt cannot reach a configured remote-only catalog", async t => {
  const { workspace, state } = await fixture(t);
  await writeFile(join(state, "config.json"), JSON.stringify({
    models: [{ key: "remote", model, runtime: "ollama", endpoint: "https://fixtures.invalid", ...budget,
      evidence: "synthetic", tested: ["read", "edit", "run"] }],
    profiles: { personal: { allowRemoteInference: true } },
  }));
  t.mock.method(globalThis, "fetch", () => assert.fail("No network probing for ambiguous remote candidates"));
  const { client } = await openDailyApplication(workspace, state, "personal");
  t.after(() => client.close());
  const route = () => assert.fail("Ambiguous prompt cannot be routed remotely");
  await assert.rejects(client.run({ instruction: "This one." }, undefined, undefined, new AbortController().signal, route),
    /No eligible model/);
  await assert.rejects(client.run({ instruction: "This one." }, undefined, "remote", new AbortController().signal, route),
    /Ambiguous request with a remote pin/);
});

test("an ambiguous partial turn keeps the local-only binding on continuation", async t => {
  const { workspace, state } = await fixture(t);
  const entry = { model, runtime: "ollama", ...budget, evidence: "synthetic", tested: ["read"] };
  await writeFile(join(state, "config.json"), JSON.stringify({
    models: [{ ...entry, key: "local", endpoint: "http://127.0.0.1:11434" },
      { ...entry, key: "remote", endpoint: "https://fixtures.invalid" }],
    profiles: { personal: { allowRemoteInference: true } },
  }));
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    assert.equal(url.hostname, "127.0.0.1");
    return Response.json(url.pathname === "/api/tags" ? { models: [{ name: model }] } : { done: true });
  });
  const { client } = await openDailyApplication(workspace, state, "personal");
  t.after(() => client.close());
  let session;
  const initial = await client.run({ instruction: "This one." }, undefined, "local", new AbortController().signal,
    info => { session = info.session; });
  assert.equal(initial.reason, "empty_response");
  await assert.rejects(client.run({ instruction: "Continue the original objective." }, session, "remote", new AbortController().signal,
    () => assert.fail("Partial recovery cannot route to a remote backend"), true), /Ambiguous request with a remote pin/);
});

test("cancellation prevents same-group descendants from continuing", { skip: process.platform === "win32" }, async t => {
  const { workspace } = await fixture(t);
  const command = prepareCommand(new Workspace(workspace), "personal", { command: process.execPath,
    args: ["-e", `
      const {spawn} = require("node:child_process");
      spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').writeFileSync('late-marker', 'not stopped'), 1200)"]);
      console.log("ready");
      setTimeout(() => {}, 2500);
    `] });
  const controller = new AbortController();
  const result = await command.execute(AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]), (_, text) => {
    if (text.includes("ready")) controller.abort();
  });
  assert.equal(controller.signal.aborted, true);
  assert.equal(result.ok, false);
  assert.equal(result.code, "cancelled");
  await delay(1350);
  await absent(join(workspace, "late-marker"));
});

test("recovery projections use recorded work, diffs and failure identity; recall restores Unicode drafts", () => {
  const transcript = new Transcript();
  const turnId = "turn";
  const emit = (event) => transcript.append({ id: randomUUID(), sessionId: "s", turnId, ...event });
  const check = { command: "npm", args: ["test"], paths: ["file"] };
  const work = { state: "blocked_or_interrupted", verification: "unverified", files: ["file"], unknownEffects: true,
    checks: [{ status: "failed", callId: "test", check }], untrackedCommands: false };
  emit({ type: "start", data: { instruction: "Implement.", mode: "code", plan: { objective: "Implement.", constraints: [], checks: [check] } } });
  emit({ type: "tool-result", callId: "edit", data: { result: JSON.stringify({ ok: true, changed: true, path: "file",
    diff: { before: "", after: "é\n", startLine: 1 } }) } });
  emit({ type: "tool-result", callId: "test", data: { result: JSON.stringify({ ok: false, command: "npm", exitCode: 1 }) } });
  emit({ type: "execution-checkpoint", data: { work, pauseReason: "unknown_effect" } });
  emit({ type: "complete", data: { status: "blocked", reason: "empty_response", rounds: 1, calls: 2, work } });
  assert.match(rowDetail(transcript.rows[0]), /Expected check: npm test/);
  assert.match(rowDetail(transcript.changes()[0]), /\+ é$/u);
  assert.equal(transcript.firstFailedCheck().row.callId, "test");
  assert.match(rowDetail(transcript.rows.at(-1)), /effects are unknown/);

  const history = new PromptHistory();
  history.remember("previous");
  const original = edit({ text: "", cursor: 0 }, "insert", "👩‍💻\nA\u0301");
  assert.equal(edit(original, "backspace").text, "👩‍💻\n");
  assert.equal(edit({ text: "\na", cursor: 2 }, "up").cursor, 0);
  assert.deepEqual(history.move(original, -1), { text: "previous", cursor: 8 });
  assert.deepEqual(history.move(original, 1), original);
});
