import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cases } from "./evals/cases.mjs";
import { runCase, runSuite } from "./evals/run.mjs";
import { commandPlatform, restrictedCandidate } from "../build/host/native-platform.js";

test("offline coding evals pass and produce a repeatable report without timings", async () => {
  const first = await runSuite();
  const restricted = restrictedCandidate() ? "pass" : "skip";
  const statuses = ["pass", commandPlatform().personal ? "pass" : "skip", restricted, restricted, "pass", "pass"];
  assert.deepEqual(first.results.map(({ status }) => status), statuses, JSON.stringify(first, null, 2));
  assert.deepEqual(await runSuite(), first);
});

test("offline eval CLI runs and cleans up under an aliased temp directory", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vain-eval-alias-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "target");
  const alias = join(root, "alias");
  await mkdir(target);
  await symlink(target, alias, "junction"); // Directory symlink on POSIX; junction on Windows.

  const runner = new URL("./evals/run.mjs", import.meta.url).href;
  const fixtures = new URL("./evals/cases.mjs", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { runCli } from ${JSON.stringify(runner)};
    import { cases } from ${JSON.stringify(fixtures)};
    process.exitCode = await runCli([], [cases.find(({ id }) => id === "find-callers")]);
  `], { encoding: "utf8", timeout: 10000, env: { ...process.env, TMPDIR: alias, TEMP: alias, TMP: alias } });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr + child.stdout);
  const report = JSON.parse(child.stdout);
  assert.deepEqual(report.results.map(({ id, status }) => [id, status]), [["find-callers", "pass"]]);
  assert.deepEqual(await readdir(target), []);
});

test("offline eval rejects an unintended file even if the agent turn completed", async () => {
  const original = cases.find(({ id }) => id === "find-callers");
  const report = await runCase({
    ...original,
    scripts(before) {
      const [search, answer] = original.scripts(before);
      return [search, [
        { type: "tool-call", name: "write", argumentsRaw: JSON.stringify({ path: "unwanted.txt", content: "Unexpected\n" }) },
        { type: "complete" },
      ], answer];
    },
  }, { timings: true });
  assert.equal(report.turns.at(-1).status, "completed");
  assert.equal(report.status, "fail");
  assert.deepEqual(report.unexpectedPaths, ["unwanted.txt"]);
  assert.equal(report.checks["only declared effects attempted"], false);
  assert.equal(report.checks["exact changed paths"], false);
  assert.ok(Number.isFinite(report.elapsedMs));
});

for (const exception of [false, true]) {
  test(`offline eval CLI reports ${exception ? "an exception" : "a failed check"} and runs the next case`, () => {
    const runner = new URL("./evals/run.mjs", import.meta.url).href;
    const fixtures = new URL("./evals/cases.mjs", import.meta.url).href;
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
      import { runCli } from ${JSON.stringify(runner)};
      import { cases } from ${JSON.stringify(fixtures)};
      const lookup = cases.find(({ id }) => id === "find-callers");
      const failing = { ...lookup, id: "injected-failure", checks: {
        "injected check": () => {
          if (${exception}) throw new Error("synthetic-nonreportable-diagnostic");
          return false;
        },
      } };
      process.exitCode = await runCli([], [failing, lookup]);
    `], { encoding: "utf8", timeout: 10000 });
    assert.ifError(child.error);
    assert.equal(child.status, 1, child.stderr);
    assert.doesNotMatch(child.stdout + child.stderr, /synthetic-nonreportable-diagnostic/);
    const report = JSON.parse(child.stdout);
    assert.equal(report.fail, 1);
    assert.equal(report.pass, 1);
    assert.deepEqual(report.results.map(({ id, status }) => [id, status]), [
      ["injected-failure", "fail"], ["find-callers", "pass"],
    ]);
    if (exception) assert.equal(report.results[0].reason, "case_execution_error");
    else assert.equal(report.results[0].checks["injected check"], false);
  });
}
