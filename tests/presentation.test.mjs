import assert from "node:assert/strict";
import test from "node:test";
import { diffPreview } from "../build/ui-bridge/presentation.js";

// The bridge mirrors the Ink transcript's rowDetail diff block: a `@@ line`
// header, U+2212 (−) for removed lines and ASCII + for added lines.
const edit = { diff: { before: "a\nb", after: "a\nb\nc", startLine: 10 } };
const expected = ["@@ line 10 @@", "− a", "− b", "+ a", "+ b", "+ c"];

test("renders a patch diff preview with the Ink markers", () => {
  assert.deepEqual(diffPreview(edit, "patch"), expected);
});

test("renders a write diff preview the same way", () => {
  assert.deepEqual(diffPreview(edit, "write"), expected);
});

test("falls back to ? when the start line is unknown", () => {
  assert.deepEqual(diffPreview({ diff: { before: "old", after: "new" } }, "patch"),
    ["@@ line ? @@", "− old", "+ new"]);
});

test("returns no preview for tools that do not edit code", () => {
  assert.deepEqual(diffPreview(edit, "run"), []);
  assert.deepEqual(diffPreview(edit, undefined), []);
});

test("returns no preview when both sides are blank", () => {
  assert.deepEqual(diffPreview({ diff: { before: "", after: "" } }, "patch"), []);
  assert.deepEqual(diffPreview({ diff: { before: " ", after: "\n\t" } }, "write"), []);
});

test("returns no preview without a usable diff", () => {
  assert.deepEqual(diffPreview({}, "patch"), []);
  assert.deepEqual(diffPreview({ diff: { after: "b" } }, "patch"), []);
  assert.deepEqual(diffPreview({ diff: { before: 1, after: "b" } }, "write"), []);
  assert.deepEqual(diffPreview(null, "write"), []);
  assert.deepEqual(diffPreview("payload", "patch"), []);
});
