import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../build/terminal/cli.js", import.meta.url));
const observer = fileURLToPath(new URL("./fixtures/observe-network.mjs", import.meta.url));
async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "vain-authoring-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  await mkdir(home);
  const run = (args, input) => spawnSync(process.execPath, ["--import", observer, cli, "addons", ...args], {
    cwd: dir, input, encoding: "utf8", timeout: 5000,
    env: { HOME: home, USERPROFILE: home, NODE_DISABLE_COMPILE_CACHE: "1",
      VAIN_TEST_NETWORK_LOG: join(dir, "network.log") },
  });
  const noEffects = async expected => {
    assert.deepEqual((await readdir(dir)).sort(), ["home", ...expected].sort());
    assert.deepEqual(await readdir(home), [], "authoring must not initialize a private state directory");
  };
  return { dir, run, noEffects };
}
function success(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}
function rejected(result, message) {
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, message);
  assert.doesNotMatch(result.stderr, /SYNTHETIC_DO_NOT_ECHO/);
}

test("built CLI prints a no-grants starter and packs and validates guest text without running it", async t => {
  const { dir, run, noEffects } = await fixture(t);
  const starter = success(run(["template"]));
  assert.deepEqual(starter.manifest.capabilities, []);
  assert.deepEqual(starter.manifest.contributions.tools, []);
  assert.equal(starter.manifest.services, undefined);
  success(run(["pack"], JSON.stringify(starter)));
  const source = 'throw new Error("SYNTHETIC_DO_NOT_ECHO");\n';
  const input = JSON.stringify({ manifest: { ...starter.manifest, description: "SYNTHETIC_DO_NOT_ECHO" }, source });
  const packed = run(["pack"], input);
  const archive = success(packed);
  assert.equal(archive.files["entry.js"], source);
  assert.equal(success(run(["pack"], input)).sha256, archive.sha256, "packing is deterministic");
  await noEffects([]);
  const path = join(dir, "sample.vain-addon");
  await writeFile(path, packed.stdout);
  const validated = success(run(["validate", "sample.vain-addon"]));
  assert.deepEqual(validated, { valid: true, digest: archive.sha256, sdkVersion: 1, tools: 0, commands: 1, readScopes: 0 });
  assert.match(validated.digest, /^[0-9a-f]{64}$/);
  assert.equal(await readFile(path, "utf8"), packed.stdout);
  const pack = source => run(["pack"], JSON.stringify({ manifest: starter.manifest, source }));
  const small = pack("x");
  success(small);
  const remaining = 384 * 1024 - Buffer.byteLength(small.stdout) + 1;
  const limit = pack("\\".repeat(Math.floor(remaining / 2)) + "x".repeat(remaining % 2));
  const limitArchive = success(limit);
  assert.equal(Buffer.byteLength(limit.stdout), 384 * 1024, "no extra byte is appended at the archive limit");
  await writeFile(join(dir, "limit.vain-addon"), limit.stdout);
  assert.equal(success(run(["validate", "limit.vain-addon"])).digest, limitArchive.sha256);
  await noEffects(["sample.vain-addon", "limit.vain-addon"]);
});

test("built authoring CLI rejects unsafe shape, paths, encoding, sizes and digests without state or output", async t => {
  const { dir, run, noEffects } = await fixture(t);
  const { manifest, source } = success(run(["template"]));
  const pack = (input = { manifest, source }) => run(["pack"], JSON.stringify(input));
  const archive = success(pack());
  rejected(run(["pack"], "SYNTHETIC_DO_NOT_ECHO"), /UTF-8 JSON/);
  rejected(run(["pack"], Buffer.of(0xff)), /UTF-8 JSON/);
  rejected(pack({ manifest, source, file: "SYNTHETIC_DO_NOT_ECHO" }), /Expected \{ manifest, source \}/);
  rejected(pack({ manifest: { ...manifest, entrySha256: "SYNTHETIC_DO_NOT_ECHO" }, source }), /without entrySha256/);
  rejected(pack({ manifest: { ...manifest, entry: "../escape.js" }, source }), /Check entry name/);
  rejected(pack({ manifest: { ...manifest, capabilities: [{ type: "read", pathPattern: "../private" }] }, source }),
    /workspace-relative read scopes/);
  rejected(pack({ manifest, source: "x".repeat(256 * 1024 + 1) }), /Check entry name, source encoding and package size limits/);
  rejected(run(["pack"], " ".repeat(384 * 1024 + 1)), /exceeds 384 KiB/);
  rejected(run(["pack", "--state-dir", join(dir, "state")], "{}"), /Usage:/);
  rejected(run(["validate", "input.vain-addon", "--profile", "personal"]), /Usage:/);
  rejected(run(["validate", ".env"]), /outside sensitive paths/);
  rejected(run(["validate", "id_ed25519"]), /outside sensitive paths/);
  rejected(run(["validate", "entry.js"]), /outside sensitive paths/);
  await mkdir(join(dir, "directory.vain-addon"));
  rejected(run(["validate", "directory.vain-addon"]), /regular/);
  rejected(run(["validate", "SYNTHETIC_DO_NOT_ECHO.vain-addon"]), /Could not read the selected .vain-addon archive/);
  const bad = {
    "tampered.vain-addon": JSON.stringify({ ...archive, files: { ...archive.files, "entry.js": `${source}// edited` } }),
    "traversal.vain-addon": JSON.stringify({ ...archive, files: { ...archive.files, "../escape.js": "text" } }),
    "oversized.vain-addon": " ".repeat(384 * 1024 + 1),
  };
  for (const [file, value] of Object.entries(bad)) await writeFile(join(dir, file), value);
  rejected(run(["validate", "tampered.vain-addon"]), /Entry digest does not match/);
  rejected(run(["validate", "traversal.vain-addon"]), /contain only/);
  rejected(run(["validate", "oversized.vain-addon"]), /bounded regular file/);
  const expected = ["directory.vain-addon", ...Object.keys(bad)];
  if (process.platform !== "win32") {
    await symlink("tampered.vain-addon", join(dir, "linked.vain-addon"));
    rejected(run(["validate", "linked.vain-addon"]), /without symbolic links/);
    await link(join(dir, "tampered.vain-addon"), join(dir, "hardlink.vain-addon"));
    rejected(run(["validate", "hardlink.vain-addon"]), /bounded regular file/);
    expected.push("linked.vain-addon", "hardlink.vain-addon");
  }
  await noEffects(expected);
});
