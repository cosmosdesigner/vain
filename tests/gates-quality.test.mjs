import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  requiredEvals, requiredTests, runStages, unsupportedTest, verifyEvalReport, verifyPackedManifest, verifyTestReport,
} from "../scripts/gates-evidence.mjs";
import { offlinePackageManagerEnv, stageDependencies } from "../scripts/gates-dependencies.mjs";
import { verifyPackedSdk } from "../scripts/gates-sdk.mjs";
import { isGateInput, stageTree } from "../scripts/gates-tree.mjs";

function tap({ names = requiredTests, extra = [], skips = 1, total = names.length + 1 + extra.length } = {}) {
  const rows = [...names, `${unsupportedTest} # SKIP`, ...extra];
  return ["build banners", "TAP version 13", ...rows.map((name, i) => `ok ${i + 1} - ${name}`),
    `1..${rows.length}`, `# tests ${total}`, `# pass ${total - skips}`, "# fail 0", "# cancelled 0",
    `# skipped ${skips}`, "# todo 0"].join("\n");
}

test("gate accepts TAP only with required tests and the specific platform skip", () => {
  assert.deepEqual(verifyTestReport(tap()), { passed: requiredTests.length, skipped: [unsupportedTest] });
  assert.throws(() => verifyTestReport(tap({ names: requiredTests.filter((name) => !name.startsWith("reopened handoff")) })), /missing.*handoff/);
  assert.throws(() => verifyTestReport(tap({ names: requiredTests.filter((name) => !name.startsWith("capture and compare")) })),
    /missing.*capture and compare/);
  assert.throws(() => verifyTestReport(tap({ extra: ["new case # SKIP"], skips: 2 })), /unexpected skipped/);
  assert.throws(() => verifyTestReport(tap().replace(unsupportedTest, "another platform case")), /unexpected skipped/);
  assert.throws(() => verifyTestReport(tap().replace(/\n1\.\.\d+/, "\n1..999")), /incomplete TAP plan/);
  assert.throws(() => verifyTestReport(tap().replace("# fail 0", "# fail 1")), /test failure/);
  assert.throws(() => verifyTestReport(tap({ extra: ["new case # EXPECTED FAILURE"] })), /non-passing/);
  assert.throws(() => verifyTestReport(tap().replace("# todo 0", "    ok 1 - nested test # SKIP\n# todo 0")), /unexpected skipped/);
  assert.throws(() => verifyTestReport("TAP version 13\n1..0"), /missing TAP tests/);
});

test("gate requires real passing SDK consumer TAP without accepting any skips", () => {
  const options = { required: ["consumer case"], expectedSkips: [] };
  const report = [
    "TAP version 13", "ok 1 - consumer case", "1..1", "# tests 1", "# pass 1", "# fail 0",
    "# cancelled 0", "# skipped 0", "# todo 0",
  ].join("\n");
  assert.deepEqual(verifyTestReport(report, options), { passed: 1, skipped: [] });
  assert.throws(() => verifyTestReport(report.replace("consumer case", "different case"), options), /missing.*consumer case/);
  assert.throws(() => verifyTestReport(report.replace("consumer case", "consumer case # SKIP")
    .replace("# pass 1", "# pass 0").replace("# skipped 0", "# skipped 1"), options), /unexpected skipped/);
  assert.throws(() => verifyTestReport("TAP version 13\n1..0", options), /missing TAP tests/);
});

const evals = () => ({
  schemaVersion: 1, provider: "scripted", pass: requiredEvals.length, fail: 0, skip: 0,
  results: requiredEvals.map((id) => ({ id, status: "pass", unexpectedPaths: [],
    checks: { "exact changed paths": true, "only declared effects attempted": true } })),
});
const evalOutput = (report) => `build banners\n${JSON.stringify(report, null, 2)}\n`;
test("gate requires external evidence for every scripted evaluation despite a zero command exit", () => {
  const report = evals();
  assert.deepEqual(verifyEvalReport(evalOutput(report)), requiredEvals);
  assert.throws(() => verifyEvalReport(evalOutput({ ...report, pass: report.pass - 1, results: report.results.slice(1) })),
    /missing eval find-callers/);
  assert.throws(() => verifyEvalReport(evalOutput({ ...report, results: [...report.results, report.results[0]] })), /duplicate/);
  report.results[0].status = "skip";
  assert.throws(() => verifyEvalReport(evalOutput(report)), /find-callers did not pass/);
  report.results[0].status = "fail";
  assert.throws(() => verifyEvalReport(evalOutput(report)), /find-callers did not pass/);
  report.results[0].status = "pass";
  report.results[0].unexpectedPaths = ["outside.txt"];
  assert.throws(() => verifyEvalReport(evalOutput(report)), /changed unexpected paths/);
  assert.throws(() => verifyEvalReport("build passed"), /missing eval report/);
});

test("gate blocks required failures and skips but continues independent checks", async () => {
  const seen = {};
  const record = (id, result) => { seen[id] = result.status; };
  assert.equal(await runStages([
    { id: "pack", run: () => { throw new Error("pack failed"); } },
    { id: "pty", after: ["pack"], run: () => assert.fail("must not launch") },
    { id: "tests", run: () => {} },
    { id: "live", required: false, skip: "not invoked" },
  ], record), false);
  assert.deepEqual(seen, { pack: "FAIL", pty: "SKIP", tests: "PASS", live: "SKIP" });
  assert.equal(await runStages([{ id: "required", skip: "missing prerequisite" }], record), false);
  assert.equal(await runStages([{ id: "live", required: false, skip: "not invoked" }], record), true);
});

test("gate tree identifies staged dirty bytes, never stages excluded inputs or follows symlinks", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "vain-gates-test-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const source = join(temp, "source");
  await mkdir(join(source, "src"), { recursive: true });
  const inputs = ["package.json", "src/main.ts", ".env", "src/.env.local", "src/secret.ts",
    "src/node_modules/skip.ts", "tests/fixtures/config.json", "src/.private/data.ts"];
  assert.deepEqual(inputs.filter(isGateInput), ["package.json", "src/main.ts"]);
  await writeFile(join(source, "package.json"), "{}");
  await writeFile(join(source, "src/main.ts"), "export {};");
  const first = await stageTree(source, join(temp, "one"), inputs);
  assert.match(first.treeId, /^[a-f0-9]{64}$/);
  assert.equal(first.count, 2);
  assert.deepEqual(await stageTree(source, join(temp, "two"), [...inputs].reverse()), first);
  await writeFile(join(source, "src/main.ts"), "export const change = 1;");
  const dirtyStage = join(temp, "dirty");
  const dirty = await stageTree(source, dirtyStage, inputs);
  assert.notEqual(dirty.treeId, first.treeId);
  assert.equal(await readFile(join(dirtyStage, "src/main.ts"), "utf8"), "export const change = 1;");
  await symlink("main.ts", join(source, "src/link.ts"));
  await assert.rejects(() => stageTree(source, join(temp, "linked"), [...inputs, "src/link.ts"]), /Not a regular gate input file/);
  await rm(join(source, "src/link.ts"));
  await symlink("src", join(source, "addons"));
  await assert.rejects(() => stageTree(source, join(temp, "linked-dir"), [...inputs, "addons/vain-git/entry.js"]),
    /Not a regular gate input directory/);
});

test("gate stages all eligible TypeScript under src and rejects incomplete typecheck inputs", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "vain-gates-source-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const source = join(temp, "source");
  await mkdir(join(source, "src", "Nested_Dir"), { recursive: true });
  const inputs = ["src/Foo.ts", "src/foo.types.ts", "src/types.d.ts", "src/Nested_Dir/View_Item.tsx",
    "src/Nested_Dir/legacy.cts", "src/Nested_Dir/modern.mts"];
  for (const path of inputs) await writeFile(join(source, path), "export {};");
  const stage = join(temp, "staged");
  assert.equal((await stageTree(source, stage, inputs)).count, inputs.length);
  for (const path of inputs) assert.equal(await readFile(join(stage, path), "utf8"), "export {};");
  await assert.rejects(() => stageTree(source, join(temp, "unlisted"), inputs.slice(1)), /not a Git gate input: src\/Foo\.ts/);
  assert.ok(!isGateInput("src/Nested_Dir/.env.local") && !isGateInput("src/Nested_Dir/config.json"));
  const unsafe = "src/Nested_Dir/secret_fixture.ts";
  await writeFile(join(source, unsafe), "// synthetic excluded source\n");
  const rejected = join(temp, "rejected");
  await assert.rejects(() => stageTree(source, rejected, [...inputs, unsafe]), /outside the safe gate allowlist/);
  await assert.rejects(() => readFile(join(rejected, inputs[0])), { code: "ENOENT" });
});

test("gate tree includes offline support and never silently drops a test matched by pnpm", async (t) => {
  const support = [
    "scripts/gates-dependencies.mjs", "scripts/offline-baseline.mjs",
    "tests/dto-acceptance.mjs", "tests/evals/paired.mjs", "tests/evals/paired-fixture.mjs",
    "tests/paired-baseline.test.mjs", "tests/knowledge-pty.py", "tests/terminal-replay.py", "tests/release-replay.py",
    "tests/fixtures/observe-network.mjs", "tests/fixtures/terminal-provider.mjs",
    "tests/fixtures/legacy-session.mjs", "tests/fixtures/session-v1.sql",
    "tests/fixtures/dto-baseline/reset.mjs", "tests/fixtures/dto-baseline/template/src/profile.test.ts",
    ...["docs", "git", "search", "test"].map((id) => `addons/vain-${id}/entry.js`),
  ];
  assert.deepEqual(support.filter(isGateInput), support);
  const temp = await mkdtemp(join(tmpdir(), "vain-gates-test-inputs-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const source = join(temp, "source");
  await mkdir(join(source, "tests"), { recursive: true });
  const testPath = "tests/_case.extra_v2.test.mjs";
  await writeFile(join(source, testPath), "// synthetic test input\n");
  const stage = join(temp, "staged");
  assert.equal((await stageTree(source, stage, [testPath])).count, 1);
  assert.equal(await readFile(join(stage, testPath), "utf8"), "// synthetic test input\n");
  await assert.rejects(() => stageTree(source, join(temp, "unlisted"), []), /not a Git gate input/);
  const excluded = "tests/unsafe name.test.mjs";
  await writeFile(join(source, excluded), "// should never be staged\n");
  await assert.rejects(() => stageTree(source, join(temp, "excluded"), [testPath, excluded]), /outside the safe gate allowlist/);
});

test("gate stages only explicit SDK consumer inputs, not neighboring files", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "vain-gates-sdk-inputs-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const source = join(temp, "source");
  const stage = join(temp, "staged");
  const allowed = [
    "packages/sdk/README.md",
    "packages/sdk/tsconfig.consumer.json",
    "packages/sdk/examples/word-count.ts",
    "packages/sdk/tests/consumer.test.ts",
  ];
  const excluded = [
    "packages/sdk/README.private.md",
    "packages/sdk/tsconfig.private.json", "packages/sdk/examples/other.ts", "packages/sdk/tests/other.test.ts",
    "packages/sdk/tests/credentials.ts", "packages/sdk/examples/.env", "packages/sdk/dist/consumer.test.ts",
    "packages/sdk/.consumer-build/tests/consumer.test.js",
  ];
  const candidates = [...allowed, ...excluded];
  assert.deepEqual(candidates.filter(isGateInput), allowed);
  for (const relative of candidates) {
    const path = join(source, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "synthetic input\n");
  }
  assert.equal((await stageTree(source, stage, candidates)).count, allowed.length);
  for (const relative of allowed) assert.equal(await readFile(join(stage, relative), "utf8"), "synthetic input\n");
  for (const relative of excluded) await assert.rejects(() => lstat(join(stage, relative)), { code: "ENOENT" });
});

test("packed SDK requires declaration and ESM targets for each public export with no linked or source payload", async (t) => {
  const pkg = await realpath(await mkdtemp(join(tmpdir(), "vain-gates-packed-sdk-")));
  t.after(() => rm(pkg, { recursive: true, force: true }));
  const manifest = {
    name: "@vain/sdk", version: "1.1.0", type: "module", dependencies: { ajv: "^8.20.0" },
    exports: Object.fromEntries([[".", "index"], ["./bundle", "bundle"], ["./schemas", "schemas"], ["./testing", "testing"]]
      .map(([name, file]) => [name, { types: `./dist/${file}.d.ts`, import: `./dist/${file}.js` }])),
  };
  const writeManifest = (value) => writeFile(join(pkg, "package.json"), JSON.stringify(value));
  await writeManifest(manifest);
  await mkdir(join(pkg, "dist"));
  for (const entry of Object.values(manifest.exports)) {
    for (const file of Object.values(entry)) await writeFile(join(pkg, file), "export {};");
  }
  await verifyPackedSdk(manifest, pkg);

  const withoutTesting = structuredClone(manifest);
  delete withoutTesting.exports["./testing"];
  await writeManifest(withoutTesting);
  await assert.rejects(() => verifyPackedSdk(manifest, pkg), /manifest mismatch: exports/);
  await assert.rejects(() => verifyPackedSdk(withoutTesting, pkg), /missing packed SDK \.\/testing types/);
  await writeManifest(manifest);

  const declaration = join(pkg, manifest.exports["./testing"].types);
  await rm(declaration);
  await assert.rejects(() => verifyPackedSdk(manifest, pkg), { code: "ENOENT" });
  await symlink("index.d.ts", declaration, "file");
  await assert.rejects(() => verifyPackedSdk(manifest, pkg), /unexpected packed SDK entry: package\/dist\/testing\.d\.ts/);
  await rm(declaration);
  await writeFile(declaration, "export {};");
  await writeFile(join(pkg, "dist", "testing.ts"), "export {};");
  await assert.rejects(() => verifyPackedSdk(manifest, pkg), /unexpected packed SDK entry: package\/dist\/testing\.ts/);
});

test("package smoke rejects any packed bin or dependency drift", () => {
  const manifest = { name: "vain", version: "1.0.0", bin: { vain: "build/terminal/cli.js" }, dependencies: { ink: "7.0.5" } };
  assert.doesNotThrow(() => verifyPackedManifest(manifest, structuredClone(manifest)));
  assert.throws(() => verifyPackedManifest(manifest, { ...manifest, bin: { vain: "different.js" } }), /mismatch: bin/);
  assert.throws(() => verifyPackedManifest(manifest, { ...manifest, dependencies: {} }), /mismatch: dependencies/);
  assert.throws(() => verifyPackedManifest(manifest, { ...manifest, version: "1.0.1" }), /mismatch: version/);
});

test("gate disables pnpm dependency verification and network across both config namespaces", () => {
  for (const prefix of ["npm_config_", "PNPM_CONFIG_"]) {
    for (const [name, value] of Object.entries({
      offline: "true", verify_deps_before_run: "false",
      manage_package_manager_versions: "false", update_notifier: "false",
    })) {
      assert.equal(offlinePackageManagerEnv[prefix + (prefix === "PNPM_CONFIG_" ? name.toUpperCase() : name)], value);
    }
  }
  assert.equal(offlinePackageManagerEnv.COREPACK_ENABLE_NETWORK, "0");
});

async function provisionedFixture(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "vain-gates-modules-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const modules = join(temp, "node_modules");
  const staged = join(temp, "isolated modules");
  const store = join(modules, ".pnpm", "tool@1", "node_modules");
  const pkg = join(store, "@scope", "tool");
  const shim = join(modules, ".bin", "tsc");
  const executable = join(pkg, "cli.js");
  for (const directory of [pkg, join(modules, "@scope"), join(modules, ".bin")]) {
    await mkdir(directory, { recursive: true });
  }
  await writeFile(join(pkg, "package.json"), '{"name":"@scope/tool"}');
  await writeFile(executable, "#!/usr/bin/env node\n", { mode: 0o755 });
  await symlink("../.pnpm/tool@1/node_modules/@scope/tool", join(modules, "@scope", "tool"));
  await symlink(executable, join(modules, ".bin", "alias"));
  const writeShim = (target, nodePath = store) => writeFile(shim, [
    "#!/bin/sh",
    'if [ -z "$NODE_PATH" ]; then',
    `  export NODE_PATH="${nodePath}"`,
    "else",
    `  export NODE_PATH="$NODE_PATH:${nodePath}"`,
    "fi",
    'if [ -x "$basedir/node" ]; then',
    `  exec "$basedir/node" "$basedir/${target}" "$@"`,
    "else",
    `  exec node "$basedir/${target}" "$@"`,
    "fi",
    "",
  ].join("\n"), { mode: 0o755 });
  const writePnpm12Shim = ({
    shimPath = shim,
    nodePath = [join(pkg, "node_modules"), store, join(modules, ".pnpm", "node_modules")].join(":"),
    target = "../@scope/tool/cli.js",
    inherited = ':"$NODE_PATH"',
    relativeEntries,
  } = {}) => {
    const list = relativeEntries?.join(":") ?? `'${nodePath}'`;
    return writeFile(shimPath, [
      "#!/bin/sh",
      'if [ -z "$NODE_PATH" ]; then',
      `  export NODE_PATH=${list}`,
      "else",
      `  export NODE_PATH=${list}${inherited}`,
      "fi",
      'if [ -n "$exe" ] && [ -x "$basedir/node.exe" ]; then',
      `  exec "$basedir/node.exe"  "$basedir_win"/'${target}' "$@"`,
      'elif [ -x "$basedir/node" ]; then',
      `  exec "$basedir/node"  "$basedir_abs"/'${target}' "$@"`,
      "else",
      `  exec node  "$basedir_abs"/'${target}' "$@"`,
      "fi",
      "",
    ].join("\n"), { mode: 0o755 });
  };
  await writeShim("../@scope/tool/cli.js");
  const manifest = { devDependencies: { "@scope/tool": "1.0.0" } };
  return { temp, modules, staged, store, shim, executable, writeShim, writePnpm12Shim, manifest };
}

test("gate isolates dependency files, scoped links, and bin paths from the provisioned tree", async (t) => {
  const { modules, staged, store, shim, executable, manifest } = await provisionedFixture(t);
  await stageDependencies(modules, staged, manifest);
  assert.ok((await lstat(staged)).isDirectory());
  const stagedBin = join(staged, ".bin", "alias");
  assert.ok((await lstat(stagedBin)).isSymbolicLink());
  assert.equal(await readlink(stagedBin), "../.pnpm/tool@1/node_modules/@scope/tool/cli.js");
  assert.equal(await realpath(stagedBin), await realpath(join(staged, "@scope", "tool", "cli.js")));
  const stagedShim = await readFile(join(staged, ".bin", "tsc"), "utf8");
  assert.ok(stagedShim.includes('export NODE_PATH="$basedir/../.pnpm/tool@1/node_modules"'));
  assert.ok(stagedShim.includes('exec node "$basedir/../@scope/tool/cli.js" "$@"'));
  assert.ok(!stagedShim.includes(modules));
  assert.ok((await readFile(shim, "utf8")).includes(store));
  await writeFile(stagedBin, "changed in the stage");
  assert.equal(await readFile(executable, "utf8"), "#!/usr/bin/env node\n");
});

test("gate relocates the pnpm 12 literal NODE_PATH list and preserves its optional inherited suffix", async (t) => {
  const { modules, staged, shim, writePnpm12Shim, manifest } = await provisionedFixture(t);
  await writePnpm12Shim();
  const original = await readFile(shim, "utf8");
  await stageDependencies(modules, staged, manifest);
  const relocated = await readFile(join(staged, ".bin", "tsc"), "utf8");
  const list = "$basedir/../.pnpm/tool@1/node_modules/@scope/tool/node_modules:"
    + "$basedir/../.pnpm/tool@1/node_modules:$basedir/../.pnpm/node_modules";
  assert.deepEqual(relocated.split("\n").filter((line) => line.includes("export NODE_PATH=")), [
    `  export NODE_PATH="${list}"`,
    `  export NODE_PATH="${list}:$NODE_PATH"`,
  ]);
  assert.deepEqual(relocated.match(/^\s*exec .*$/gm), original.match(/^\s*exec .*$/gm));
  assert.equal(await readFile(shim, "utf8"), original);
});

const pnpm12RelativeEntry = (path) => `"$basedir_abs"/'${path}'`;

test("gate preserves validated pnpm 12 basedir_abs NODE_PATH lists unchanged", async (t) => {
  const { modules, staged, shim, writePnpm12Shim, manifest } = await provisionedFixture(t);
  await writePnpm12Shim({
    relativeEntries: [
      "../.pnpm/tool@1/node_modules/@scope/tool/node_modules",
      "../.pnpm/tool@1/node_modules",
      "../.pnpm/node_modules",
    ].map(pnpm12RelativeEntry),
  });
  const original = await readFile(shim, "utf8");
  await stageDependencies(modules, staged, manifest);
  assert.equal(await readFile(join(staged, ".bin", "tsc"), "utf8"), original);
  assert.equal(await readFile(shim, "utf8"), original);
});

test("gate preserves pnpm 12 NODE_PATH entries that purely ascend from a nested bin directory", async (t) => {
  const { modules, staged, writePnpm12Shim, manifest } = await provisionedFixture(t);
  const nested = join(modules, ".pnpm", "is-in-ci@2.0.0", "node_modules", "is-in-ci");
  await mkdir(join(nested, "node_modules", ".bin"), { recursive: true });
  await writeFile(join(nested, "package.json"), '{"name":"is-in-ci"}');
  await writeFile(join(nested, "cli.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
  const nestedShim = join(nested, "node_modules", ".bin", "is-in-ci");
  await writePnpm12Shim({
    shimPath: nestedShim,
    target: "../../cli.js",
    relativeEntries: [pnpm12RelativeEntry(".."), pnpm12RelativeEntry("../../..")],
  });
  const original = await readFile(nestedShim, "utf8");
  await stageDependencies(modules, staged, manifest);
  assert.equal(await readFile(join(staged, ".pnpm", "is-in-ci@2.0.0", "node_modules", "is-in-ci",
    "node_modules", ".bin", "is-in-ci"), "utf8"), original);
});

for (const [name, breakProvisioning, error] of [
  ["scoped dependency", async ({ modules }) => {
    const path = join(modules, "@scope", "tool");
    await rm(path);
    await symlink("../.pnpm/missing", path);
  }, /Broken provisioned dependency link: @scope\/tool/],
  ["nested dependency", async ({ store }) => {
    await symlink("expired", join(store, "transitive"));
  }, /Broken provisioned dependency link: .*transitive/],
  ["missing declared package", async ({ manifest }) => {
    manifest.dependencies = { "@scope/missing": "1.0.0" };
  }, /Broken provisioned dependency package: @scope\/missing/],
  ["bin symlink", async ({ modules }) => {
    await symlink("expired", join(modules, ".bin", "broken"));
  }, /Broken provisioned dependency link: \.bin\/broken/],
  ["bin shim", async ({ writeShim }) => {
    await writeShim("../@scope/tool/missing.js");
  }, /Broken provisioned dependency bin shim: \.bin\/tsc/],
  ["missing tsc shim", async ({ shim }) => {
    await rm(shim);
  }, /Broken provisioned dependency bin: \.bin\/tsc/],
  ["bin shim with stale absolute paths", async ({ temp, writeShim }) => {
    await writeShim("../@scope/tool/cli.js", join(temp, "deleted", "node_modules"));
  }, /Unsupported provisioned dependency bin shim: \.bin\/tsc/],
  ["pnpm 12 shim with external NODE_PATH", async ({ temp, store, writePnpm12Shim }) => {
    await writePnpm12Shim({ nodePath: `${store}:${temp}` });
  }, /Unsupported provisioned dependency bin shim: \.bin\/tsc/],
  ["pnpm 12 shim with an expansion inside the literal list", async ({ store, writePnpm12Shim }) => {
    await writePnpm12Shim({ nodePath: `${store}/$(unexpected)` });
  }, /Unsupported provisioned dependency bin shim: \.bin\/tsc/],
  ["pnpm 12 shim with an unexpected NODE_PATH suffix", async ({ writePnpm12Shim }) => {
    await writePnpm12Shim({ inherited: ':"$OTHER_PATH"' });
  }, /Unsupported provisioned dependency bin shim: \.bin\/tsc/],
  ["pnpm 12 relative NODE_PATH escaping node_modules", async ({ writePnpm12Shim }) => {
    await writePnpm12Shim({ relativeEntries: [pnpm12RelativeEntry("../../outside")] });
  }, /Unsupported provisioned dependency bin shim: \.bin\/tsc/],
  ["pnpm 12 relative NODE_PATH ascending after a path component", async ({ writePnpm12Shim }) => {
    await writePnpm12Shim({ relativeEntries: [pnpm12RelativeEntry("../@scope/tool/../other")] });
  }, /Unsupported provisioned dependency bin shim: \.bin\/tsc/],
  ["pnpm 12 relative NODE_PATH ascending immediately after a component", async ({ writePnpm12Shim }) => {
    await writePnpm12Shim({ relativeEntries: [pnpm12RelativeEntry("is-in-ci/../other")] });
  }, /Unsupported provisioned dependency bin shim: \.bin\/tsc/],
  ["pnpm 12 relative NODE_PATH with a bare ascent escaping node_modules", async ({ writePnpm12Shim }) => {
    await writePnpm12Shim({ relativeEntries: [pnpm12RelativeEntry("../..")] });
  }, /Unsupported provisioned dependency bin shim: \.bin\/tsc/],
  ["pnpm 12 relative NODE_PATH with an absolute component", async ({ store, writePnpm12Shim }) => {
    await writePnpm12Shim({ relativeEntries: [pnpm12RelativeEntry("../.pnpm"), pnpm12RelativeEntry(store)] });
  }, /Unsupported provisioned dependency bin shim: \.bin\/tsc/],
  ["pnpm 12 relative NODE_PATH with a shell expansion", async ({ writePnpm12Shim }) => {
    await writePnpm12Shim({ relativeEntries: [pnpm12RelativeEntry("../.pnpm") + '$(unexpected)'] });
  }, /Unsupported provisioned dependency bin shim: \.bin\/tsc/],
  ["pnpm 12 relative NODE_PATH with an unexpected suffix", async ({ writePnpm12Shim }) => {
    await writePnpm12Shim({ relativeEntries: [pnpm12RelativeEntry("../.pnpm")], inherited: ':"$OTHER_PATH"' });
  }, /Unsupported provisioned dependency bin shim: \.bin\/tsc/],
  ["pnpm 12 shim with an external exec target", async ({ writePnpm12Shim }) => {
    await writePnpm12Shim({ target: "../../outside.js" });
  }, /Provisioned dependency bin shim: \.bin\/tsc points outside node_modules/],
  ["pnpm 12 shim with a missing exec target", async ({ writePnpm12Shim }) => {
    await writePnpm12Shim({ target: "../@scope/tool/missing.js" });
  }, /Broken provisioned dependency bin shim: \.bin\/tsc/],
  ["pnpm 12 shim with an expansion inside the exec target", async ({ writePnpm12Shim }) => {
    await writePnpm12Shim({ target: "../@scope/tool/$(unexpected)" });
  }, /Unsupported provisioned dependency bin shim: \.bin\/tsc/],
  ["link outside node_modules", async ({ temp, modules }) => {
    await symlink(temp, join(modules, "outside"));
  }, /Provisioned dependency link: outside points outside node_modules/],
]) {
  test(`gate rejects broken provisioning before running scripts: ${name}`, async (t) => {
    const fixture = await provisionedFixture(t);
    await breakProvisioning(fixture);
    await assert.rejects(() => stageDependencies(fixture.modules, fixture.staged, fixture.manifest), error);
  });
}
