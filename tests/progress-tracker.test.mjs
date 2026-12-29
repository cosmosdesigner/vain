import assert from "node:assert/strict";
import test from "node:test";
import { ProgressTracker } from "../build/core/progress-tracker.js";

test("the tracker remembers recent evidence without retaining an unlimited history", () => {
  const tracker = new ProgressTracker();
  const read = path => tracker.record("read", JSON.stringify({ path }),
    { ok: true, path, startLine: 1, endLine: 1, hash: "same" }, {});
  assert.equal(read("old").repeatedInspection, false);
  for (let i = 0; i < 520; i++) {
    read(`file-${i}`);
    read("hot");
  }
  assert.equal(read("hot").repeatedInspection, true);
  assert.equal(read("old").repeatedInspection, false);
  assert.equal(read("old").repeatedInspection, true);
});

test("an edit invalidates evidence for the written path, even if its bytes return to a previous state", () => {
  const tracker = new ProgressTracker();
  const read = path => tracker.record("read", JSON.stringify({ path }),
    { ok: true, path, startLine: 1, endLine: 1, hash: "original" }, {});
  read("a.ts");
  read("b.ts");
  tracker.record("patch", "{}", { ok: true, verified: true, changed: true, path: "./a.ts" }, {});
  assert.equal(read("a.ts").repeatedInspection, false);
  assert.equal(read("b.ts").repeatedInspection, true);
});

test("search result order is irrelevant, but a different match counts as new evidence", () => {
  const tracker = new ProgressTracker();
  const search = (query, entries) => tracker.record("search", JSON.stringify({ query }),
    { ok: true, entries, truncated: false }, {});
  const a = { path: "a.ts", line: 1, text: "an example" };
  const b = { path: "b.ts", line: 4, text: "another example" };
  assert.equal(search("example", [a, b]).repeatedInspection, false);
  assert.equal(search("exa", [b, a]).repeatedInspection, true);
  assert.equal(search("another", [b]).repeatedInspection, false);
});

test("failed checks after a confirmed edit get a fresh failure count, but denials do not", () => {
  const tracker = new ProgressTracker();
  const command = { command: "npm", args: ["test"] };
  const run = result => tracker.record("run", JSON.stringify(command), result, command);
  const failed = { ok: false, code: "nonzero_exit", exitCode: 1 };
  const denied = { ok: false, code: "denied" };
  const edit = () => tracker.record("patch", "{}", { ok: true, verified: true, changed: true, path: "a.ts" }, {});
  assert.equal(run(failed).failureCount, 1);
  assert.equal(run(denied).failureCount, 1);
  edit();
  assert.equal(run(failed).failureCount, 1);
  assert.equal(run(failed).failureCount, 2);
  assert.equal(run(denied).failureCount, 2);
});
