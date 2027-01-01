import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import nodeModule, { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { dirname } from "node:path/posix";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { enableInteractiveCompileCache } from "../build/terminal/compile-cache.js";

const uid = 501;
const home = "/Users/vain-user";
const workspace = "/workspace";
const cache = `${home}/.cache/vain/interactive-node-v1`;
const version = `${cache}/node-version`;

function fixture(t) {
  const restore = [];
  function property(object, key, value) {
    const original = Object.getOwnPropertyDescriptor(object, key);
    Object.defineProperty(object, key, { configurable: true, value });
    restore.push(() => original ? Object.defineProperty(object, key, original) : delete object[key]);
  }
  function env(key, value) {
    const original = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    restore.push(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  property(process, "platform", "darwin");
  property(process, "getuid", () => uid);
  property(process, "geteuid", () => uid);
  env("NODE_DISABLE_COMPILE_CACHE", undefined);
  env("NODE_COMPILE_CACHE", undefined);
  env("HOME", workspace);
  env("XDG_CACHE_HOME", workspace);
  env("TMPDIR", workspace);

  const dirs = new Map();
  function add(name, options = {}) {
    dirs.set(name, { kind: "dir", uid, mode: 0o700, dev: 1, ino: dirs.size + 1, nlink: 1, ...options });
  }
  add("/", { uid: 0, mode: 0o755 });
  add("/Users", { uid: 0, mode: 0o755 });
  add(home);
  add(workspace);
  const calls = [];
  function missing(code) { return Object.assign(new Error(code), { code }); }
  t.mock.method(os, "userInfo", () => ({ uid, homedir: home }));
  t.mock.method(nodeModule, "getCompileCacheDir", () => undefined);
  t.mock.method(nodeModule, "enableCompileCache", (...args) => { calls.push(["enable", ...args]); });
  t.mock.method(fs, "lstatSync", (name, options) => {
    const node = dirs.get(name);
    if (!node && options?.throwIfNoEntry === false) return undefined;
    if (!node) throw missing("ENOENT");
    return { ...node, isDirectory: () => node.kind === "dir", isFile: () => node.kind === "file" };
  });
  property(fs, "realpathSync", Object.assign(() => assert.fail("expected native realpath"), { native: (name) => name }));
  t.mock.method(fs, "mkdirSync", (name, options) => {
    if (dirs.has(name)) throw missing("EEXIST");
    assert.equal(dirs.get(dirname(name))?.kind, "dir");
    calls.push(["mkdir", name, options.mode]);
    add(name, { mode: options.mode });
  });
  t.mock.method(fs, "readdirSync", (name) => [...dirs.keys()].filter((entry) => entry !== name && dirname(entry) === name)
    .map((entry) => entry.slice(name.length + 1)));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    for (const reset of restore.reverse()) reset();
    syncBuiltinESMExports();
  });

  function seedCache() {
    for (const name of [`${home}/.cache`, `${home}/.cache/vain`, cache, version]) add(name);
    add(`${version}/abcd1234`, { kind: "file", mode: 0o600 });
  }
  return { add, calls, dirs, env, property, seedCache };
}

test("interactive cache uses the OS account rather than HOME, XDG or TMPDIR", (t) => {
  const { calls } = fixture(t);
  enableInteractiveCompileCache(workspace);
  assert.deepEqual(calls, [
    ["mkdir", `${home}/.cache`, 0o700], ["mkdir", `${home}/.cache/vain`, 0o700],
    ["mkdir", cache, 0o700], ["enable", cache],
  ]);
});

test("interactive cache reuses private Node cache entries", (t) => {
  const { calls, seedCache } = fixture(t);
  seedCache();
  enableInteractiveCompileCache(workspace);
  assert.deepEqual(calls, [["enable", cache]]);
});

for (const [label, change] of [
  ["platform other than macOS", ({ property }) => property(process, "platform", "linux")],
  ["Node opt-out", ({ env }) => env("NODE_DISABLE_COMPILE_CACHE", "1")],
  ["user-configured cache", ({ env }) => env("NODE_COMPILE_CACHE", "/chosen-by-user")],
  ["already-enabled cache", () => { nodeModule.getCompileCacheDir.mock.mockImplementation(() => "/already-enabled"); }],
  ["different effective UID", ({ property }) => property(process, "geteuid", () => 0)],
  ["account owner mismatch", () => { os.userInfo.mock.mockImplementation(() => ({ uid: 999, homedir: home })); }],
  ["relative account home", () => { os.userInfo.mock.mockImplementation(() => ({ uid, homedir: "relative" })); }],
  ["unavailable account", () => { os.userInfo.mock.mockImplementation(() => { throw new Error("account unavailable"); }); }],
  ["non-canonical home", () => { fs.realpathSync.native = () => "/different"; }],
  ["group-writable ancestor", ({ dirs }) => { dirs.get("/Users").mode = 0o775; }],
  ["world-writable home", ({ dirs }) => { dirs.get(home).mode = 0o702; }],
  ["home owned by someone else", ({ dirs }) => { dirs.get(home).uid = 0; }],
  ["symlink ancestor", ({ dirs }) => { dirs.get("/Users").kind = "symlink"; }],
  ["symlink cache parent", ({ dirs }) => { dirs.get(`${home}/.cache`).kind = "symlink"; }],
  ["group-accessible cache", ({ dirs }) => { dirs.get(cache).mode = 0o750; }],
  ["symlink Node version directory", ({ dirs }) => { dirs.get(version).kind = "symlink"; }],
  ["writable Node version directory", ({ dirs }) => { dirs.get(version).mode = 0o777; }],
  ["symlink cache entry", ({ dirs }) => { dirs.get(`${version}/abcd1234`).kind = "symlink"; }],
  ["hardlinked cache entry", ({ dirs }) => { dirs.get(`${version}/abcd1234`).nlink = 2; }],
  ["writable cache entry", ({ dirs }) => { dirs.get(`${version}/abcd1234`).mode = 0o666; }],
  ["workspace that aliases an ancestor", ({ dirs }) => { dirs.set(workspace, dirs.get(home)); }],
  ["workspace that aliases the cache", ({ dirs }) => { dirs.set(workspace, dirs.get(cache)); }],
]) {
  test(`interactive cache is skipped without writing for ${label}`, (t) => {
    const setup = fixture(t);
    setup.seedCache();
    change(setup);
    assert.doesNotThrow(() => enableInteractiveCompileCache(workspace));
    assert.deepEqual(setup.calls, []);
  });
}

test("interactive cache failure does not propagate", (t) => {
  const { seedCache } = fixture(t);
  seedCache();
  nodeModule.enableCompileCache.mock.mockImplementation(() => { throw new Error("cache unavailable"); });
  assert.doesNotThrow(() => enableInteractiveCompileCache(workspace));
  assert.equal(nodeModule.enableCompileCache.mock.callCount(), 1);
});

test("CLI preserves help, version and non-interactive rejection", () => {
  const cli = fileURLToPath(new URL("../build/terminal/cli.js", import.meta.url));
  for (const [args, status, output] of [
    [["--help"], 0, /Usage: vain/],
    [["--version"], 0, /^\d+\.\d+\.\d+/],
    [[], 1, /Vain needs an interactive terminal/],
  ]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stdout + result.stderr, output);
  }
});
