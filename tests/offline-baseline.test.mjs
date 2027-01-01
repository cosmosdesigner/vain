import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const runner = fileURLToPath(new URL("../scripts/offline-baseline.mjs", import.meta.url));

test("offline baseline samples the built help command and reports runtime and limits", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "vain-offline-baseline-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { stdout, stderr } = await exec(process.execPath, [runner, "--samples", "3"], {
    cwd: home, env: { HOME: home, USERPROFILE: home, NODE_DISABLE_COMPILE_CACHE: "1" }, timeout: 20_000,
  });
  const report = JSON.parse(stdout);
  assert.equal(stderr, "");
  assert.equal(report.runtime.node, process.versions.node);
  assert.equal(report.runtime.v8, process.versions.v8);
  assert.equal(report.runtime.platform, process.platform);
  assert.match(report.measurement, /CLI --help/);
  assert.equal(report.requestedSamples, 3);
  assert.equal(report.attemptedSamples, 3);
  assert.equal(report.completedSamples, 3);
  assert.equal(report.failure, null);
  assert.equal(report.limits.compileCacheEnabled, false);
  assert.equal(report.limits.filesystemCachesReset, false);
  assert.equal(report.limits.warmupSamples, 0);
  const { min, max, p50, p95, samples } = report.timingsMs;
  assert.equal(samples.length, 3);
  assert(samples.every((ms) => Number.isFinite(ms) && ms >= 0));
  assert.equal(min, Math.min(...samples));
  assert.equal(p50, samples.toSorted((a, b) => a - b)[1]);
  assert.equal(p95, max);
  assert.equal(max, Math.max(...samples));
  assert(!stdout.includes(home));
  assert.deepEqual(await readdir(home), []);
});

test("offline baseline rejects invalid sample counts and does not echo invalid input", async () => {
  for (const samples of ["0", "101", "1.5", "synthetic-private-input"]) {
    await assert.rejects(() => exec(process.execPath, [runner, "--samples", samples], { timeout: 8000 }), (error) => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, "");
      assert.match(error.stderr, /--samples 1-100/);
      assert.doesNotMatch(error.stderr, /synthetic-private-input/);
      return true;
    });
  }
});
