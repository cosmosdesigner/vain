import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./fixtures/interactive-ink.mjs", import.meta.url));
for (const mode of ["optimized", "shape", "missing", "unknown", "failed"]) {
  test(`interactive Ink dependency loading: ${mode}`, () => {
    const result = spawnSync(process.execPath, [fixture, mode], { encoding: "utf8", timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  });
}
