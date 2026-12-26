import assert from "node:assert/strict";
import test from "node:test";
import { ToolProgress, argumentHint } from "../build/core/tool-recovery.js";

const call = (name, args) => ({ name, argumentsRaw: JSON.stringify(args) });

test("argument hints stay compact and point at the declared contract", () => {
  assert.match(argumentHint("run"), /npm/);
  assert.match(argumentHint("patch"), /write/);
  assert.match(argumentHint("write"), /content/);
  assert.match(argumentHint("read"), /search/);
  assert.match(argumentHint("search"), /query/);
});

test("a verified create supersedes an earlier missing read of the same path", () => {
  const progress = new ToolProgress();
  progress.record(call("read", { path: "cavalos.md" }), { ok: false, code: "missing_path" }, { path: "cavalos.md" }, "x");
  assert.equal(progress.blocked, true);
  progress.record(call("patch", { path: "cavalos.md", expectedHash: null, oldText: "", newText: "# h" }),
    { ok: true, created: true, verified: true, path: "cavalos.md" }, { path: "cavalos.md" }, "x");
  assert.equal(progress.blocked, false);
});

test("a verified write create supersedes an earlier missing read of the same path", () => {
  const progress = new ToolProgress();
  progress.record(call("read", { path: "cavalos.md" }), { ok: false, code: "missing_path" }, { path: "cavalos.md" }, "x");
  progress.record(call("write", { path: "cavalos.md", content: "# h" }),
    { ok: true, created: true, verified: true, path: "cavalos.md" }, { path: "cavalos.md" }, "x");
  assert.equal(progress.blocked, false);
});

test("a corrected write call resolves its own earlier invalid-arguments failure", () => {
  const progress = new ToolProgress();
  // The first call is malformed JSON; identity falls back to the raw arguments.
  progress.record({ name: "write", argumentsRaw: '{"path":"new.md","content":42}' },
    { ok: false, code: "invalid_arguments" }, { path: "new.md" }, "invalid");
  assert.equal(progress.blocked, true);
  // The corrected call normalizes to the same [write, path] identity.
  progress.record(call("write", { path: "new.md", content: "# h" }),
    { ok: true, created: true, verified: true, path: "new.md" }, { path: "new.md" }, "x");
  assert.equal(progress.blocked, false);
});

test("an unrelated failure is never superseded by another operation", () => {
  const progress = new ToolProgress();
  progress.record(call("read", { path: "a.md" }), { ok: false, code: "missing_path" }, { path: "a.md" }, "x");
  progress.record(call("patch", { path: "b.md", expectedHash: null, oldText: "", newText: "y" }),
    { ok: true, created: true, verified: true, path: "b.md" }, { path: "b.md" }, "x");
  assert.equal(progress.blocked, true);
});

test("a policy denial is not cleared by a later unrelated success", () => {
  const progress = new ToolProgress();
  progress.record(call("patch", { path: "src/denied.txt" }), { ok: false, code: "denied" },
    { path: "src/denied.txt" }, "x");
  progress.record(call("run", { command: "npm", args: ["test"] }),
    { ok: true, exitCode: 0 }, { command: "npm", args: ["test"] }, "y");
  assert.equal(progress.blocked, true);
});

test("a recovered command normalizes to the same logical operation", () => {
  const progress = new ToolProgress();
  // An invalid "mkdir -p" as one string is the model's first attempt.
  progress.record(call("run", { command: "mkdir -p", args: [] }), { ok: false, code: "invalid_arguments" }, {}, "x");
  assert.equal(progress.blocked, true);
  // The corrected call separates the executable from its argument.
  progress.record(call("run", { command: "mkdir", args: ["-p"] }), { ok: true, exitCode: 0 }, {}, "y");
  assert.equal(progress.blocked, false);
});

test("a command with extra arguments does not supersede a missing-argument failure", () => {
  const progress = new ToolProgress();
  progress.record(call("run", { command: "mkdir -p", args: [] }), { ok: false, code: "invalid_arguments" }, {}, "x");
  progress.record(call("run", { command: "mkdir", args: ["-p", "."] }), { ok: true, exitCode: 0 }, {}, "y");
  assert.equal(progress.blocked, true);
});

test("an unverified write blocks later edits to the same path without replaying it", () => {
  const progress = new ToolProgress();
  progress.record(call("patch", { path: "cavalos.md" }),
    { ok: false, code: "patch_outcome_unknown", path: "cavalos.md" }, { path: "cavalos.md" }, "x");
  assert.equal(progress.uncertainWrite("cavalos.md"), true);
  assert.equal(progress.uncertainWrite("other.md"), false);
});
