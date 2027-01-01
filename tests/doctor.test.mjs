import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, readdir, symlink, writeFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../build/terminal/cli.js", import.meta.url));

test("doctor reports availability and configured capabilities without exposing input or credentials", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vain-doctor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [workspace, state, home] = ["repo", "state", "home"].map((name) => join(root, name));
  for (const dir of [workspace, home]) await mkdir(dir, { mode: 0o700 });
  const calls = [];
  const server = createServer((request, response) => {
    calls.push(`${request.method} ${request.url}`);
    if (request.url === "/api/tags") {
      return response.end(JSON.stringify({ models: ["private-model-id", "private-second-id"]
        .map((name) => ({ name, digest: `sha256:${"a".repeat(64)}` })) }));
    }
    if (request.url === "/v1/models") response.writeHead(302, { location: "/must-not-follow" });
    response.end("private-response");
  });
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const run = (profile) => exec(process.execPath, [cli, "doctor", "--state-dir", state, "--profile", profile], {
    cwd: workspace, env: { PATH: process.env.PATH, HOME: home }, timeout: 8000,
  });
  const empty = await run("work");
  assert.equal(JSON.parse(empty.stdout).config, "absent");
  await assert.rejects(() => stat(state), { code: "ENOENT" });
  await mkdir(state, { mode: 0o700 });
  const catalogueEntry = (key, runtime, model, endpoint, digest) => ({ key, runtime, model, endpoint, digest,
    contextTokens: 32768, reserveTokens: 4096, tested: ["read", "edit"], evidence: "private-evidence" });
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const hostId = "urn:uuid:fab46612-d026-40f2-8373-9bc5a64353d4";
  await writeFile(join(state, "config.json"), JSON.stringify({
    profiles: { personal: { allowRemoteInference: true, openAIHostId: hostId } },
    models: [catalogueEntry("private-key", "ollama", "private-model-id", endpoint, "a".repeat(64)),
      catalogueEntry("wrong-digest", "ollama", "private-second-id", endpoint, "b".repeat(64)),
      catalogueEntry("missing-model", "ollama", "private-absent", endpoint),
      catalogueEntry("other-backend", "llama-server", "llama-private", endpoint),
      catalogueEntry("remote", "ollama", "remote-private", "https://private-origin.invalid"),
      catalogueEntry("cloud", "openai", "cloud-private")],
  }));
  await mkdir(join(home, ".config/vain"), { recursive: true, mode: 0o700 });
  // Invalid synthetic contents: doctor must only check file metadata.
  await writeFile(join(home, ".config/vain/chatgpt.json"), "private-token", { mode: 0o600 });
  for (const profile of ["personal", "work"]) {
    const { stdout, stderr } = await run(profile);
    assert(!/private-|fab46612|wrong-digest|other-backend/.test(stdout + stderr));
    const report = JSON.parse(stdout);
    const login = profile === "work" ? "disabled-by-profile" :
      process.platform === "darwin" ? "keychain-not-probed" : "local-record-present-unverified";
    assert.equal(report.login, login);
    assert.equal(report.profile, profile);
    assert.equal(report.runtime.supported, true);
    assert.equal(report.commands.mode, profile === "work" ? "restricted" : "personal");
    assert.deepEqual(report.models.map(({ status }) => status),
      ["model-served", "digest-mismatch", "model-not-served", "endpoint-unavailable", "remote-not-probed", login]);
    assert.deepEqual(report.models[0].configuredTested, ["read", "edit"]);
  }
  assert.deepEqual(calls, ["GET /api/tags", "GET /v1/models", "GET /api/tags", "GET /v1/models"]);
  await writeFile(join(state, "config.json"), '{"models":"private-invalid"}');
  await assert.rejects(() => run("personal"), (error) => {
    assert.equal(error.code, 1);
    assert.equal(JSON.parse(error.stdout).config, "invalid-or-unreadable");
    assert(!error.stdout.includes("private-invalid"));
    return true;
  });
});

test("offline doctor checks first-run prerequisites without network, child probes or state creation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vain-offline-doctor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), state = join(root, "user-state");
  await mkdir(workspace);
  const guard = `data:text/javascript,${encodeURIComponent(`
    import { Socket } from "node:net";
    import child from "node:child_process";
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const forbidden = () => process.exit(91);
    globalThis.fetch = Socket.prototype.connect = forbidden;
    for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) child[name] = forbidden;
    const readFile = fs.readFile;
    fs.readFile = (file, ...args) => typeof file === "string" && /[\\\\/](config\\.json|profile-[a-f0-9]+)$/.test(file)
      ? forbidden() : readFile(file, ...args);
    syncBuiltinESMExports();
  `)}`;
  const run = (...args) => exec(process.execPath, ["--import", guard, cli, "doctor", "--offline", ...args], {
    cwd: workspace, timeout: 8000, env: { NODE_DISABLE_COMPILE_CACHE: "1" },
  });
  const report = JSON.parse((await run("--state-dir", state, "--profile", "work")).stdout);
  assert.equal(report.mode, "offline");
  assert.equal(report.runtime.supported, true);
  assert.equal(report.requestedProfile, "work");
  assert.equal(report.checks.terminal.status, "warning");
  assert.equal(report.checks.state.status, "ok");
  assert.match(report.checks.state.message, /does not exist yet/);
  assert.equal(report.checks.models.status, "not-checked");
  assert.equal(report.checks.profile.status, "not-checked");
  assert.notEqual(report.checks.restrictedExecution.status, "ok");
  assert.deepEqual(await readdir(root), ["workspace"]);

  await mkdir(state, { mode: 0o700 });
  const config = join(state, "config.json");
  await writeFile(config, "synthetic-private-invalid-config", { mode: 0o600 });
  const { stdout, stderr } = await run("--state-dir", state);
  assert.equal(JSON.parse(stdout).checks.config.status, "not-checked");
  assert.doesNotMatch(stdout + stderr, /synthetic-private-invalid-config|user-state/);
  assert.deepEqual(await readdir(state), ["config.json"]);
  assert.equal(await readFile(config, "utf8"), "synthetic-private-invalid-config");
  assert.deepEqual(await readdir(workspace), []);

  const help = await run("--help");
  assert.match(help.stdout, /--offline checks local prerequisites/);
});

test("offline doctor refuses state inside the workspace without exposing paths", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vain-offline-doctor-paths-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const assertBlocked = (path) => assert.rejects(() => exec(process.execPath, [cli, "doctor", "--offline",
    "--state-dir", path], { cwd: workspace, timeout: 8000, env: { NODE_DISABLE_COMPILE_CACHE: "1" } }), (error) => {
    assert.equal(error.code, 1);
    const { state, config } = JSON.parse(error.stdout).checks;
    assert.equal(state.status, "blocked");
    assert.match(state.message, /outside the workspace/);
    assert.equal(config.status, "not-checked");
    assert.doesNotMatch(error.stdout + error.stderr, /synthetic-private-path/);
    return true;
  });
  await assertBlocked(join(workspace, "synthetic-private-path"));
  if (process.platform !== "win32") {
    const alias = join(root, "alias");
    await symlink(workspace, alias);
    await assertBlocked(join(alias, "synthetic-private-path"));
  }
  assert.deepEqual(await readdir(workspace), []);
});

test("offline doctor blocks non-private POSIX state without repairing permissions", {
  skip: process.platform === "win32",
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vain-offline-doctor-permissions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), state = join(root, "state");
  await Promise.all([mkdir(workspace), mkdir(state, { mode: 0o755 })]);
  await chmod(state, 0o755);
  const before = (await stat(state)).mode;
  assert.notEqual(before & 0o077, 0, "fixture must be non-private");
  await assert.rejects(() => exec(process.execPath, [cli, "doctor", "--offline", "--state-dir", state], {
    cwd: workspace, timeout: 8000, env: { NODE_DISABLE_COMPILE_CACHE: "1" },
  }), (error) => {
    assert.equal(error.code, 1);
    const { state, config } = JSON.parse(error.stdout).checks;
    assert.equal(state.status, "blocked");
    assert.match(state.message, /0700/);
    assert.equal(config.status, "not-checked");
    return true;
  });
  assert.equal((await stat(state)).mode, before);
  assert.deepEqual(await readdir(state), []);
});
