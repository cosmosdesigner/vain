import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";
import { runAddon } from "../build/host/addon-runner.js";
import { bundledPackages } from "../build/host/addon-package.js";
import { Workspace } from "../build/host/workspace.js";
import { Addons } from "../build/host/addons.js";
import { bundle } from "../build/sdk/bundle.js";
import searchManifest from "../addons/vain-search/manifest.mjs";
import testManifest from "../addons/vain-test/manifest.mjs";
import docsManifest from "../addons/vain-docs/manifest.mjs";

const source = async id => readFile(new URL(`../addons/${id}/entry.js`, import.meta.url), "utf8");
const invoke = (entry, name, args, broker) => runAddon({
  source: entry, name, args, signal: new AbortController().signal, broker, started() {},
});

test("first-party manifests are SDK-v1 scoped and contribute their intended operations", () => {
  assert.equal(searchManifest.id, "vain-search");
  assert.deepEqual(searchManifest.services.search, ["."]);
  assert.equal(searchManifest.contributions.tools[0].name, "vain_search");
  assert.equal(testManifest.id, "vain-test");
  assert.deepEqual(testManifest.services.processes.map(item => item.args), [["node", "--test"], ["node", "--test"]]);
  assert.equal(docsManifest.id, "vain-docs");
  assert.deepEqual(docsManifest.capabilities, [{ type: "read", pathPattern: "." }]);
});

test("the built-in catalog contains all three new first-party add-ons", async () => {
  const ids = (await bundledPackages()).map(item => item.manifest.id);
  for (const id of ["vain-search", "vain-test", "vain-docs"]) assert.ok(ids.includes(id), id);
});

test("vain-search ranks real workspace search results with local vectors and no network", async t => {
  const directory = await mkdtemp(join(tmpdir(), "vain-search-addon-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "routes.ts"), "export function routeByCapability(task) { return selectRoute(task); }\n");
  await writeFile(join(directory, "cache.ts"), "export function cacheResponse(key) { return storage.get(key); }\n");
  const workspace = new Workspace(directory);
  const result = await invoke(await source("vain-search"), "vain_search",
    { query: "route capability", limit: 5 }, request => {
      assert.deepEqual(Object.keys(request).sort(), ["op", "path", "query"]);
      assert.equal(request.op, "search");
      return workspace.search(request.path, request.query);
    });
  assert.equal(result.ok, true);
  assert.match(result.method, /no model or network/);
  assert.ok(result.results.some(item => item.path === "routes.ts"));
  assert.ok(result.results.every(item => Number.isFinite(item.score)));
});

test("vain-test returns the fixed Node test runner process result", async () => {
  const result = await invoke(await source("vain-test"), "vain_test", {}, request => {
    assert.deepEqual(request, { op: "process" });
    return { ok: true, stdout: "tests 2\npass 2\n", stderr: "", exitCode: 0,
      truncated: { stdout: false, stderr: false } };
  });
  assert.equal(result.ok, true);
  assert.equal(result.command, "node --test");
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /pass 2/);
});

test("vain-docs generates a Markdown draft from real source and its JSDoc", async t => {
  const directory = await mkdtemp(join(tmpdir(), "vain-docs-addon-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "api.ts"),
    ["/** Selects a route for the requested capability. */ export function route(task: string) {",
      "  return task;", "}", ...Array(205).fill("// padding")].join("\n"));
  const workspace = new Workspace(directory);
  const result = await invoke(await source("vain-docs"), "vain_docs",
    { path: "api.ts", title: "Routing API" }, request => {
      assert.deepEqual(request, { op: "read", path: "api.ts" });
      return workspace.read(request.path);
    });
  assert.equal(result.ok, true);
  assert.equal(result.declarations, 1);
  assert.equal(result.truncated, true);
  assert.match(result.markdown, /# Routing API/);
  assert.match(result.markdown, /Selects a route for the requested capability/);
  assert.match(result.markdown, /export function route\(task: string\)/);
  assert.match(result.markdown, /Partial source/);
});

test("vain-test runs through the real opt-in Addons process grant and preserves failed output", {
  skip: process.platform !== "darwin",
}, async t => {
  const parent = await mkdtemp(join(tmpdir(), "vain-test-addon-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const state = join(parent, "state"), workspace = join(parent, "workspace");
  await mkdir(state, { mode: 0o700 });
  await mkdir(workspace);
  const outside = join(parent, "outside.txt");
  await writeFile(outside, "synthetic outside marker");
  let connected = false;
  const server = createServer(socket => { connected = true; socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const addons = new Addons(state, "personal", workspace, undefined, "personal", [
    { addon: "vain-test", executable: "/usr/bin/env" },
  ]);
  const { archive } = bundle(testManifest, await source("vain-test"));
  const path = join(parent, "vain-test.vain-addon");
  await writeFile(path, archive, { mode: 0o600 });
  (await addons.review("install", path)).apply("allow");

  await writeFile(join(workspace, "sandbox.test.mjs"), `
    import test from "node:test";
    import assert from "node:assert/strict";
    import { readFileSync, writeFileSync } from "node:fs";
    import { spawnSync } from "node:child_process";
    test("Node test runner stays inside its sandbox", async () => {
      assert.throws(() => readFileSync(${JSON.stringify(outside)}, "utf8"));
      assert.throws(() => writeFileSync("forbidden.txt", "no"));
      const shell = spawnSync("/bin/sh", ["-c", "true"]);
      assert.notEqual(shell.status, 0);
      await assert.rejects(fetch("http://127.0.0.1:${server.address().port}/"));
    });
    test("fixture pass", () => {});
  `);
  const passed = await addons.command("vain-test", "test", {}, undefined, async () => true);
  assert.equal(passed.ok, true, JSON.stringify(passed));
  assert.match(passed.stdout, /fixture pass/);
  assert.equal(connected, false, "the restricted Node runner must not reach loopback");
  assert.equal(await readFile(join(workspace, "forbidden.txt"), "utf8").catch(() => undefined), undefined);

  await writeFile(join(workspace, "fails.test.mjs"),
    'import test from "node:test"; test("fixture failure", () => { throw new Error("expected fixture failure"); });\n');
  const failed = await addons.command("vain-test", "test", {}, undefined, async () => true);
  assert.equal(failed.ok, false);
  assert.match(failed.stdout, /fixture failure/);
  assert.deepEqual(failed.truncated, { stdout: false, stderr: false });
});
