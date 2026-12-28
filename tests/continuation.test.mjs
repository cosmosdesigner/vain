import assert from "node:assert/strict";
import test from "node:test";
import { continuationParent } from "../build/core/continuation.js";

test("continuation refuses unconfirmed effects and accepts a recorded nonzero command exit", () => {
  const end = { type: "complete", turnId: "parent", data: { status: "blocked", reason: "active_time_budget" } };
  const intent = { type: "tool-intent", turnId: "parent", callId: "call", data: { toolName: "run" } };
  const result = (value) => ({ type: "tool-result", turnId: "parent", callId: "call", data: { result: JSON.stringify(value) } });
  assert.throws(() => continuationParent([intent, end]), /unconfirmed tool outcome/);
  assert.throws(() => continuationParent([intent, result({ ok: false, code: "outcome_unknown", exitCode: 1 }), end]),
    /unconfirmed tool outcome/);
  assert.equal(continuationParent([intent, result({ ok: false, code: "nonzero_exit", exitCode: 1 }), end]), "parent");
  assert.throws(() => continuationParent([{ ...intent, data: { toolName: "patch" } }, result({ ok: true }), end]),
    /unconfirmed tool outcome/);
});
