import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { openDailyApplication } from "../build/host/daily-application.js";
import { rowDetail, Transcript } from "../build/terminal/transcript.js";
import { build } from "./fixtures/line-count/build.mjs";

const bin = fileURLToPath(new URL("../build/terminal/cli.js", import.meta.url));
const builder = fileURLToPath(new URL("./fixtures/line-count/build.mjs", import.meta.url));
const interruption = fileURLToPath(new URL("./fixtures/interrupt-addon-update.mjs", import.meta.url));
const id = "line-count";
const args = JSON.stringify({ path: "notes/file.txt" });
const core = ["read", "search", "patch", "write", "mkdir", "run"];
const cap = (pathPattern) => ({ type: "read", pathPattern });
const checked = (result) => {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
const failed = (result, message) => {
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, message);
};

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "vain-addons-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, "state"), workspace = join(dir, "workspace"), work = join(dir, "work");
  await mkdir(state, { mode: 0o700 });
  for (const root of [workspace, work]) {
    for (const folder of ["notes", "extra", "notes-other"]) {
      await mkdir(join(root, folder), { recursive: true });
      await writeFile(join(root, folder, "file.txt"), "one\r\ntwo\nthree");
    }
  }
  const archive = join(dir, "line-count-1.0.0.vain-addon");
  const built = spawnSync(process.execPath, [builder, archive], { encoding: "utf8", timeout: 5000 });
  assert.equal(built.status, 0, built.stderr);
  const invokeCli = (operands, cwd = workspace, profile = "personal", prefix = []) => spawnSync(process.execPath,
    [...prefix, bin, "addons", ...operands, "--state-dir", state, "--profile", profile], { cwd, encoding: "utf8", timeout: 8000 });
  return { dir, state, workspace, work, archive, digest: built.stdout.trim(), cli: invokeCli };
}

test("archive lifecycle via vain and actual outgoing Ollama tool definitions", async (t) => {
  const { dir, state, workspace, work, archive, digest, cli } = await setup(t);
  const outgoing = [];
  let callTool;
  let disableInFirstRound = false;
  const server = createServer(async (req, res) => {
    if (req.url === "/api/tags") return res.end('{"models":[{"name":"fixture"}]}');
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    outgoing.push(request);
    const call = callTool && !request.messages.some(({ role }) => role === "tool");
    res.setHeader("content-type", "application/x-ndjson");
    if (call) {
      if (disableInFirstRound) checked(cli(["disable", id]));
      res.write(JSON.stringify({ message: { tool_calls: [{ function: { name: callTool, arguments: JSON.parse(args) } }] }, done: false }) + "\n");
    }
    else res.write('{"message":{"content":"fixture complete"},"done":false}\n');
    res.end('{"done":true}\n');
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  await writeFile(join(state, "config.json"), JSON.stringify({ models: [{
    key: "fixture", model: "fixture", runtime: "ollama", endpoint: `http://127.0.0.1:${server.address().port}`,
    contextTokens: 32768, reserveTokens: 2048, tested: ["read"], evidence: "synthetic",
  }] }));
  const { client } = await openDailyApplication(workspace, state, "personal");
  t.after(() => client.close());
  const turn = async mode => {
    const signal = AbortSignal.timeout(6000);
    const index = outgoing.length;
    const result = await client.run({ instruction: "Read a workspace file.", mode }, undefined, "fixture", signal, () => {});
    assert.equal(result.status, "completed");
    return outgoing.slice(index);
  };
  const names = ({ tools }) => tools.map(({ function: def }) => def.name);
  assert.deepEqual(checked(cli(["list"])), []);
  const [fresh] = await turn();
  assert.deepEqual(names(fresh), ["read", "search"]);
  const [codeCatalog] = await turn("code");
  assert.deepEqual(names(codeCatalog), core);
  assert.equal(client.runnerStarts, 0);
  await assert.rejects(access(join(state, "addons-personal.lock.sqlite")), { code: "ENOENT" });

  assert.equal(checked(cli(["inspect", archive, "--digest", digest])).manifest.version, "1.0.0");
  const review = cli(["install", archive]);
  failed(review, /Review new read scopes/);
  assert.deepEqual(JSON.parse(review.stdout).requested, ["notes"]);
  assert.deepEqual(checked(cli(["list"])), []);
  assert.deepEqual(checked(cli(["install", archive, "--digest", digest, "--grants", "deny"])).grants, []);
  const [installed] = await turn("code");
  assert.deepEqual(names(installed), [...core, "line_count"]);
  assert.equal(client.runnerStarts, 0, "listing/discovery/tool advertisement must never start the runner");
  failed(cli(["invoke", id, "count_lines", args]), /No profile grant/);
  checked(cli(["grant", id, "notes"]));
  assert.deepEqual(checked(cli(["invoke", id, "count_lines", args])), { ok: true, path: "notes/file.txt", lines: 3 });
  callTool = "line_count";
  const [, round2] = await turn();
  assert.equal(JSON.parse(round2.messages.at(-1).content).lines, 3);
  assert.equal(client.runnerStarts, 1);
  callTool = "read";
  disableInFirstRound = true;
  const [beforeDisable, afterDisable] = await turn("code");
  disableInFirstRound = false;
  callTool = undefined;
  assert.deepEqual(names(beforeDisable), [...core, "line_count"]);
  assert.deepEqual(afterDisable.tools, codeCatalog.tools, "another process disabled the package during the same turn");
  assert.equal(checked(cli(["info", id])).enabled, false);
  checked(cli(["enable", id]));
  const beforeSend = outgoing.length;
  const changed = await client.run({ instruction: "Read a workspace file.", onEvent(event) {
    if (event.type === "model-round") checked(cli(["disable", id]));
  } }, undefined, "fixture", AbortSignal.timeout(6000), () => {});
  assert.equal(changed.reason, "tool_catalog_changed");
  assert.equal(outgoing.length, beforeSend, "do not send a stale snapshot after yielding to journal observers");
  checked(cli(["enable", id]));
  checked(cli(["revoke", id, "notes"]));
  failed(cli(["invoke", id, "count_lines", args]), /No profile grant/);
  checked(cli(["grant", id, "notes"]));

  const workCli = (operands) => cli(operands, work, "work");
  assert.deepEqual(checked(workCli(["list"])), []);
  assert.equal(checked(workCli(["install", archive, "--trusted", "--grants", "deny"])).trust, "trusted");
  failed(workCli(["invoke", id, "count_lines", args]), /No profile grant/);
  checked(workCli(["grant", id, "notes"]));
  assert.equal(checked(workCli(["invoke", id, "count_lines", args])).lines, 3);

  const update = join(dir, "line-count-2.0.0.vain-addon");
  const pin = await build(update, { version: "2.0.0", capabilities: [cap("notes"), cap("extra")] });
  const next = cli(["update", update]);
  failed(next, /Review new read scopes/);
  assert.deepEqual(JSON.parse(next.stdout).requested, ["extra"]);
  assert.equal(checked(cli(["info", id])).digest, digest);
  const crash = cli(["update", update, "--grants", "allow"], workspace, "personal", [`--import=${interruption}`]);
  assert.equal(crash.signal, "SIGKILL", crash.stderr);
  assert.deepEqual(checked(cli(["info", id])).grants, ["notes"]);
  assert.equal(checked(cli(["info", id])).digest, digest);
  const updated = checked(cli(["update", update, "--digest", pin, "--grants", "deny"]));
  assert.equal(updated.previous, "1.0.0");
  assert.deepEqual(updated.grants, ["notes"]);
  const extra = '{"path":"extra/file.txt"}';
  failed(cli(["invoke", id, "count_lines", extra]), /No profile grant/);
  checked(cli(["grant", id, "extra"]));
  assert.equal(checked(cli(["invoke", id, "count_lines", extra])).lines, 3);
  const bad = join(dir, "failed.vain-addon");
  await build(bad, { version: "3.0.0", entrySha256: "0".repeat(64) });
  failed(cli(["update", bad, "--grants", "allow"]), /digest/);
  assert.equal(checked(cli(["info", id])).digest, pin);
  assert.equal(checked(cli(["invoke", id, "count_lines", extra])).lines, 3);
  assert.deepEqual(checked(cli(["rollback", id])).grants, ["notes"]);
  assert.equal(checked(cli(["info", id])).digest, digest);
  failed(cli(["invoke", id, "count_lines", extra]), /No profile grant/);
  checked(cli(["disable", id]));
  failed(cli(["invoke", id, "count_lines", args]), /disabled or removed/);
  assert.deepEqual(names((await turn("code"))[0]), core);
  checked(cli(["enable", id]));
  assert.deepEqual(names((await turn("code"))[0]), [...core, "line_count"]);
  checked(cli(["remove", id]));
  assert.deepEqual(checked(cli(["list"])), []);
  failed(cli(["rollback", id]), /not installed/);
  assert.deepEqual((await turn())[0], fresh, "removal restores the exact outbound tool definitions and prompt on a clean turn");
  assert.equal(checked(workCli(["invoke", id, "count_lines", args])).lines, 3);
});

test("archive containment, bundle validation, version, digest, and stale review", async (t) => {
  const { dir, state, workspace, archive, cli } = await setup(t);
  const { client } = await openDailyApplication(workspace, state, "personal");
  const host = await client.addons();
  const candidate = join(dir, "candidate.vain-addon");
  await build(candidate, { sdkVersion: 999 });
  failed(cli(["install", candidate]), /Unsupported SDK version 999/);
  await build(candidate, { entry: "../escape.js" });
  await assert.rejects(host.inspect(candidate), { code: "invalid_package" });
  const envelope = JSON.parse(await readFile(archive, "utf8"));
  await writeFile(candidate, JSON.stringify({ ...envelope, files: { ...envelope.files, "../extra.js": "ignored?" } }));
  await assert.rejects(host.inspect(candidate), { code: "invalid_package" });
  await writeFile(candidate, JSON.stringify({ ...envelope, sha256: "0".repeat(64) }));
  await assert.rejects(host.inspect(candidate), { code: "digest_mismatch" });
  await writeFile(candidate, " ".repeat(384 * 1024 + 1));
  await assert.rejects(host.inspect(candidate), { code: "invalid_package" });
  await build(candidate, {}, " ".repeat(256 * 1024 + 1));
  await assert.rejects(host.inspect(candidate), { code: "invalid_package" });
  assert.deepEqual(host.list(), []);
  const bundle = join(dir, "unpacked");
  await mkdir(bundle);
  await writeFile(join(bundle, "manifest.json"), envelope.files["manifest.json"]);
  await symlink(archive, join(bundle, "line-count.js"));
  await assert.rejects(host.inspect(bundle), { code: "ELOOP" });
  await rm(join(bundle, "line-count.js"));
  await writeFile(join(bundle, "line-count.js"), envelope.files["line-count.js"]);
  const install = await host.review("install", bundle);
  assert.equal(install.digest, envelope.sha256);
  install.requested.push(".");
  assert.deepEqual(install.apply("allow").grants, ["notes"]);
  await build(candidate, { version: "1.1.0" });
  const review = await host.review("update", candidate);
  checked(cli(["revoke", id, "notes"]));
  assert.throws(() => review.apply("allow"), { code: "review_stale" });
  assert.deepEqual((await host.review("update", candidate)).apply("allow").grants, []);
  assert.equal(host.runnerStarts, 0);
  const conflicting = structuredClone(install.manifest.contributions);
  conflicting.tools[0].name = "read";
  await build(candidate, { id: "another", contributions: conflicting });
  assert.throws((await host.review("install", candidate)).apply.bind(undefined, "deny"), { code: "duplicate_tool" });
});

test("the guest is isolated and bounded, and both trust labels use the broker", async (t) => {
  const { dir, workspace, state, archive } = await setup(t);
  const { client } = await openDailyApplication(workspace, state, "personal");
  const host = await client.addons();
  (await host.review("install", archive, { trusted: true })).apply("allow");
  const invoke = (path = "notes/file.txt", signal) => host.command(id, "count_lines", { path }, signal);
  const variant = join(dir, "variant.vain-addon");
  let version = 0;
  const replace = async (body, capabilities = [cap("notes")]) => {
    await build(variant, { version: `2.0.${version++}`, capabilities }, `globalThis.vainAddon = { invoke(name, input, host) { ${body} } };`);
    (await host.review("update", variant)).apply("allow");
  };
  await assert.rejects(invoke("notes/../extra/file.txt"), { code: "capability_denied" });
  await assert.rejects(invoke("notes-other/file.txt"), { code: "capability_denied" });
  await symlink(join(dir, "line-count-1.0.0.vain-addon"), join(workspace, "notes", "alias.txt"));
  await assert.rejects(invoke("notes/alias.txt"), { code: "unsafe_path" });
  await assert.rejects(invoke("notes/\0file.txt"), { code: "capability_denied" });
  await assert.rejects(host.command(id, "count_lines", { path: 3 }), { code: "addon_arguments" });
  await replace("return { ok: true, globals: [typeof process, typeof require, typeof fetch, typeof os, typeof std] };");
  assert.deepEqual((await invoke()).globals, Array(5).fill("undefined"));
  await replace("while (true) {}");
  await assert.rejects(invoke(), { code: "addon_timeout" });
  const cancel = new AbortController();
  const invocation = invoke(undefined, cancel.signal);
  cancel.abort();
  await assert.rejects(invocation, { name: "AbortError" });
  await replace("return { ok: true, bytes: new ArrayBuffer(24 * 1024 * 1024).byteLength };");
  await assert.rejects(invoke(), { code: "addon_runtime" });
  await replace("function recurse() { return 1 + recurse(); } return { ok: true, value: recurse() };");
  await assert.rejects(invoke(), { code: "addon_runtime" });
  await replace("return { ok: true, oversize: 'a'.repeat(36000) };");
  await assert.rejects(invoke(), { code: "addon_result" });
  await replace("return [1, 2, 3];");
  await assert.rejects(invoke(), { code: "addon_result" });
  await replace("return { ok: false, code: { toString: null } };");
  await assert.rejects(invoke(), { code: "addon_result" });
  await replace("return { ok: true, stdout: 'x', message: { toString: null }, diff: { before: 'a', after: 'b' } };");
  const transcript = new Transcript();
  const event = { sessionId: "test", turnId: "test", callId: "call" };
  transcript.append({ ...event, type: "tool-call", data: { toolName: "line_count", argumentsRaw: args } });
  transcript.append({ ...event, type: "tool-result", data: { result: JSON.stringify(await invoke()) } });
  const detail = rowDetail(transcript.rows[0]);
  assert.match(detail, /"stdout": "x"/);
  assert.match(detail, /"toString": null/);
  assert.doesNotMatch(detail, /cwd:|@@ line/);
  await replace("for (let i = 0; i < 13; i++) host.read(input.path); return { ok: true };");
  await assert.rejects(invoke(), { code: "addon_runtime" });
  (await host.review("update", archive)).apply();
  assert.equal((await invoke()).lines, 3);
});
