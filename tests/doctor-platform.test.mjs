import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const build = process.env.VAIN_TEST_BUILD ? pathToFileURL(process.env.VAIN_TEST_BUILD + "/") : new URL("../build/", import.meta.url);
const { doctor } = await import(new URL("host/doctor.js", build));
const { openDailyConfig } = await import(new URL("host/daily-config.js", build));
const { openNewPrivateFile } = await import(new URL("host/private-state.js", build));
const { windowsRunnerAvailable } = await import(new URL("host/native-platform.js", build));
const windows = process.platform === "win32";
const missingWindowsRunner = windows && !windowsRunnerAvailable();
const keys = ["terminal", "platform", "localModels", "fileInspection", "editing",
  "commandExecution", "restrictedExecution", "quickJSIsolation", "recovery"];

async function seedConfig(file, contents) {
  const output = await openNewPrivateFile(file);
  try { await output.writeFile(contents); }
  finally { await output.close(); }
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-doctor-platform-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const workspace = join(root, "private workspace"), state = join(root, "private state");
  await mkdir(workspace, { mode: 0o700 });
  await writeFile(join(workspace, "keep.txt"), "keep original");
  return { root, workspace, state };
}

function assertMatrix(report) {
  assert.deepEqual(Object.keys(report.capabilities).sort(), [...keys].sort());
  for (const { status, evidence } of Object.values(report.capabilities)) {
    assert.match(status, /^(available|unavailable|disabled|unverified)$/);
    assert.ok(evidence.length > 0);
  }
}

function restrictedUnavailable(report) {
  return windows && report.commands.restrictedStatus === "unavailable";
}

function skipUnavailableRestrictedProbe(t, report) {
  if (!restrictedUnavailable(report)) return false;
  t.skip(report.capabilities.restrictedExecution.evidence);
  return true;
}

function assertRestrictedProbe(report) {
  const { commands, capabilities } = report;
  assert.notEqual(capabilities.restrictedExecution.status, "disabled");
  assert.equal(capabilities.restrictedExecution.status === "available", commands.restrictedStatus === "probe-passed");
  if (windows) {
    assert.equal(commands.backend, "appcontainer");
    const expected = missingWindowsRunner || restrictedUnavailable(report) ? "unavailable" : "probe-passed";
    assert.equal(commands.restrictedStatus, expected, capabilities.restrictedExecution.evidence);
    assert.equal(commands.restricted, expected);
    assert.equal(capabilities.restrictedExecution.status, missingWindowsRunner || restrictedUnavailable(report) ? "unavailable" : "available");
  }
}

test("compiled doctor probes the host without creating state or modifying the workspace", async (t) => {
  const { root, workspace, state } = await fixture(t);
  const report = await doctor(workspace, state, "work");
  if (skipUnavailableRestrictedProbe(t, report)) return;
  assertMatrix(report);
  const { capabilities, commands } = report;
  assert.equal(report.config, "absent");
  assert.equal(commands.mode, "restricted");
  assert.equal(capabilities.platform.status, report.runtime.supported ? "available" : "unavailable");
  assert.equal(capabilities.terminal.status, process.stdin.isTTY && process.stdout.isTTY ? "available" : "unavailable");
  for (const key of ["fileInspection", "quickJSIsolation"]) {
    assert.equal(capabilities[key].status, "available", capabilities[key].evidence);
  }
  assert.equal(capabilities.editing.status, missingWindowsRunner ? "unavailable" : "available", capabilities.editing.evidence);
  assertRestrictedProbe(report);
  assert.deepEqual(capabilities.commandExecution, capabilities.restrictedExecution);
  assert.equal(capabilities.recovery.status, "unverified");
  assert.deepEqual(await readdir(workspace), ["keep.txt"]);
  assert.equal(await readFile(join(workspace, "keep.txt"), "utf8"), "keep original");
  await assert.rejects(() => stat(state), { code: "ENOENT" });
  assert.ok(!JSON.stringify(report).includes(root));
});

test("compiled doctor checks loopback model metadata without following redirects or leaking identifiers", async (t) => {
  const { root, workspace, state } = await fixture(t);
  const calls = [];
  const server = createServer((request, response) => {
    calls.push(`${request.method} ${request.url}`);
    if (request.url === "/api/tags") {
      return response.end(JSON.stringify({ models: [{ name: "private-model", size: 1024, digest: `sha256:${"a".repeat(64)}` }] }));
    }
    response.writeHead(302, { location: "/must-not-follow" }).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const entry = (key, runtime, endpoint) => ({
    key, runtime, endpoint, model: "private-model", evidence: "private-evidence",
    contextTokens: 32768, reserveTokens: 4096, tested: ["read"],
  });
  const file = join(state, "config.json");
  const config = {
    profiles: { work: { commands: "disabled" } },
    models: [entry("local", "ollama", origin), entry("redirect", "llama-server", origin),
      entry("remote", "ollama", "http://192.0.2.1:8080")],
  };
  await openDailyConfig(state, workspace);
  await seedConfig(file, JSON.stringify(config));
  const report = await doctor(workspace, state, "work");
  assertMatrix(report);
  assert.equal(report.config, "valid");
  assert.equal(report.capabilities.localModels.status, "available");
  assert.match(report.capabilities.localModels.evidence, /inference was not tested/i);
  assert.equal(report.capabilities.commandExecution.status, "disabled");
  assert.equal(report.capabilities.restrictedExecution.status, "disabled");
  assert.equal(report.commands.restricted, "unavailable");
  assert.equal(report.commands.restrictedStatus, "disabled");
  assert.equal(report.capabilities.editing.status, missingWindowsRunner ? "unavailable" : "available");
  assert.deepEqual(report.models.map(({ status }) => status), ["model-served", "endpoint-unavailable", "remote-not-probed"]);
  assert.deepEqual(calls.sort(), ["GET /api/tags", "GET /v1/models"]);
  assert.equal(await readFile(file, "utf8"), JSON.stringify(config));
  assert.deepEqual(await readdir(state), ["config.json"]);
  const serialized = JSON.stringify(report);
  for (const value of [root, "private-model", "private-evidence", "192.0.2.1"]) assert.ok(!serialized.includes(value));
});

test("compiled doctor reports actual personal command execution independently of restricted execution", async (t) => {
  const { workspace, state } = await fixture(t);
  const report = await doctor(workspace, state, "personal");
  if (skipUnavailableRestrictedProbe(t, report)) return;
  assert.equal(report.commands.mode, "personal");
  const { status, evidence } = report.capabilities.commandExecution;
  assert.equal(status, missingWindowsRunner ? "unavailable" : "available", evidence);
  if (!missingWindowsRunner) assert.match(evidence, /--version/);
  assertRestrictedProbe(report);
});

test("compiled doctor never claims proof for probes skipped due to invalid configuration", async (t) => {
  const { workspace, state } = await fixture(t);
  await openDailyConfig(state, workspace);
  await seedConfig(join(state, "config.json"), '{"models":"private-invalid"}');
  const report = await doctor(workspace, state, "work");
  assertMatrix(report);
  assert.equal(report.config, "invalid-or-unreadable");
  for (const key of keys.filter((key) => key !== "terminal" && key !== "platform")) {
    assert.equal(report.capabilities[key].status, "unverified");
  }
  assert.ok(!JSON.stringify(report).includes("private-invalid"));
});
