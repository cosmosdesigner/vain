import assert from "node:assert/strict";

export const unsupportedTest = "restricted execution has no fallback on an unsupported platform";
export const requiredTests = [
  "work commands actually run on macOS, with external reads, workspace writes and network blocked",
  "small and expanded catalogs retain the newest fitting pair at the exact serialized boundary",
  "compaction near the destination limit preserves task, edit and failed verification across reopen and handoff",
  "reopened handoff approves the actual compacted request with its add-on and records its estimate",
  "handoff filters by profile and destination budget before emitting context",
  "prepare creates private, equivalent starting copies for every case",
  "verification checks actual locale behavior, rejects user-note loss, and does not print unknown paths",
  "review rejects symlink replacements and repair independently verifies the pristine test",
  "capture and compare retain failures, flag missing/mismatched/duplicate attempts and reject raw fields",
  "compare exits zero for complete synthetic pairs, not for unsupported or inconclusive attempts",
  "regression: request adapter preserves ordered messages and tool correlation",
  ...["delta", "tool-call", "tool-result", "complete", "error"].map((kind) =>
    `regression: event adapter publishes ${kind} in the SDK schema`),
  ...["read", "write", "search", "run", "unspecified"].map((kind) => `regression: tool adapter maps ${kind} capabilities`),
  ...["personal", "work"].map((kind) => `regression: local to ${kind} persists without crossing profiles`),
  ...["allow", "deny"].map((decision) => `regression: resume interrupted verification with ${decision}`),
];

export const requiredEvals = [
  "find-callers", "add-locale", "repair-test", "interrupt-reopen",
  "recover-exploratory-read", "stop-stagnant-inspections",
];

export function verifyPackedManifest(source, packed) {
  for (const key of ["name", "version", "bin", "dependencies", "optionalDependencies", "peerDependencies"]) {
    assert.deepEqual(packed[key], source[key], `packed package manifest mismatch: ${key}`);
  }
  assert.equal(packed.name, "vain");
  assert.ok(typeof packed.bin?.vain === "string" && packed.bin.vain.length, "missing packed vain bin");
  assert.ok(packed.dependencies && typeof packed.dependencies === "object" && !Array.isArray(packed.dependencies),
    "missing packed production dependencies");
}

export function verifyTestReport(output, { required = requiredTests, expectedSkips = [unsupportedTest] } = {}) {
  const lines = output.split(/\r?\n/);
  const summary = (key) => {
    const values = lines.flatMap((line) => {
      const match = new RegExp(`^# ${key} (\\d+)$`).exec(line);
      return match ? [Number(match[1])] : [];
    });
    assert.equal(values.length, 1, `missing or duplicate TAP total: ${key}`);
    return values[0];
  };
  // Node's TAP includes an unindented plan and unindented results for top-level tests.
  const plans = lines.filter((line) => /^1\.\.\d+$/.test(line));
  const top = lines.filter((line) => /^(?:not )?ok \d+/.test(line));
  assert.deepEqual(plans, [`1..${top.length}`], "incomplete TAP plan");
  assert.ok(lines.includes("TAP version 13") && top.length, "missing TAP tests");
  assert.equal(summary("fail"), 0, "test failure");
  assert.equal(summary("cancelled"), 0, "cancelled test");
  assert.equal(summary("todo"), 0, "TODO test");
  const passed = summary("pass"), skipped = summary("skipped"), total = summary("tests");
  assert.equal(passed + skipped, total, "incomplete TAP totals");
  const skippedNames = [];
  const seen = new Map();
  for (const line of lines) {
    const row = /^(\s*)(ok|not ok) \d+ - (.+)$/.exec(line);
    if (!row) continue;
    const [, indent, outcome, text] = row;
    const [, name, directive] = /^(.*?)(?:\s+#\s+(SKIP|TODO|EXPECTED FAILURE)(?:\s+.*)?)?$/i.exec(text);
    assert.ok(outcome === "ok" && (!directive || directive.toUpperCase() === "SKIP"), `non-passing TAP test: ${name}`);
    if (directive) skippedNames.push(name);
    if (!indent) seen.set(name, [...(seen.get(name) ?? []), Boolean(directive)]);
  }
  assert.deepEqual(skippedNames, expectedSkips, "unexpected skipped tests");
  assert.equal(skipped, expectedSkips.length, "unexpected TAP skip total");
  for (const name of expectedSkips) assert.deepEqual(seen.get(name), [true], `missing expected skipped test: ${name}`);
  for (const name of required) assert.deepEqual(seen.get(name), [false], `missing or non-passing test: ${name}`);
  return { passed, skipped: skippedNames };
}

export function verifyEvalReport(output) {
  // pnpm/build banners precede the pretty-printed JSON; the report is the final stdout value.
  const start = output.search(/^\{\r?$/m);
  assert.ok(start >= 0, "missing eval report");
  const report = JSON.parse(output.slice(start));
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.provider, "scripted");
  assert.ok(Array.isArray(report.results));
  const seen = new Set();
  for (const result of report.results) {
    assert.ok(typeof result.id === "string" && result.id && !seen.has(result.id), "invalid or duplicate eval ID");
    seen.add(result.id);
    assert.equal(result.status, "pass", `eval ${result.id} did not pass`);
    assert.deepEqual(result.unexpectedPaths, [], `eval ${result.id} changed unexpected paths`);
    for (const check of ["exact changed paths", "only declared effects attempted"]) {
      assert.equal(result.checks?.[check], true, `eval ${result.id} lacks evidence: ${check}`);
    }
    assert.ok(Object.values(result.checks).every((value) => value === true), `eval ${result.id} has a failed check`);
  }
  for (const id of requiredEvals) assert.ok(seen.has(id), `missing eval ${id}`);
  assert.equal(report.pass, seen.size);
  assert.equal(report.fail, 0);
  assert.equal(report.skip, 0);
  return [...seen];
}

export async function runStages(stages, record) {
  const results = new Map();
  for (const { id, run, after = [], skip } of stages) {
    let result;
    const blocked = after.filter((dependency) => results.get(dependency)?.status !== "PASS");
    if (skip || blocked.length) {
      result = { status: "SKIP", detail: skip ?? `requires PASS: ${blocked.join(", ")}` };
    } else {
      try {
        result = { status: "PASS", detail: await run() };
      } catch (error) {
        result = { status: "FAIL", detail: error.message };
      }
    }
    results.set(id, result);
    record(id, result);
  }
  return stages.every(({ id, required = true }) => !required || results.get(id).status === "PASS");
}
