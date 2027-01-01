import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkEvidence } from "../build/core/work-verification.js";
import { createCodingApplication } from "../build/host/coding-application.js";
import { createWindowsPrivateDirectory } from "../build/host/private-state.js";
import { ScriptedProvider } from "../build/providers/scripted-provider.js";
import { validateRunEvent } from "../build/sdk/index.js";
import { Transcript, workLines } from "../build/terminal/transcript.js";

const hash = (text) => createHash("sha256").update(text).digest("hex");
const call = (name, args) => ({ type: "tool-call", name, argumentsRaw: JSON.stringify(args) });
const done = { type: "complete" };
const batch = (...calls) => [...calls, done];
const final = [{ type: "delta", content: "Model conclusion." }, done];
const check = call("run", { command: "node", args: ["--test", "check.test.cjs"] });
const unrelated = call("run", { command: "node", args: ["-e", "process.exit(0)"] });
const read = call("read", { path: "note.txt" });
const patch = call("patch", { path: "note.txt", expectedHash: hash("before\n"), oldText: "before", newText: "after" });
const instruction = "Edit note.txt and preserve the newline.\nKeep the work local.\nVerify note.txt with `node --test check.test.cjs`.";

async function fixture(t, accepted = ["after\n"]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-work-evidence-")));
  const openApps = new Set();
  t.after(async () => {
    for (const app of openApps) app.close();
    await rm(root, { force: true, recursive: true });
  });
  const workspace = join(root, "workspace");
  const state = process.platform === "win32" ? join(root, "state") : root;
  if (process.platform === "win32") createWindowsPrivateDirectory(state);
  await mkdir(workspace);
  await writeFile(join(workspace, "note.txt"), "before\n");
  await writeFile(join(workspace, "check.test.cjs"), `
    require("node:test")("note contents", () => {
      require("node:assert/strict").ok(${JSON.stringify(accepted)}.includes(require("node:fs").readFileSync("note.txt", "utf8")));
    });
  `);
  return { workspace, async open(provider) {
    const app = await createCodingApplication({ workspace, provider,
      database: join(state, "sessions.sqlite"), profile: { kind: "personal" },
      modelBudgets: { fixture: { contextTokens: 32768, reserveTokens: 2048 } } });
    const close = app.close.bind(app);
    app.close = () => { if (openApps.delete(app)) close(); };
    openApps.add(app);
    return app;
  } };
}
const input = { sessionId: "work", model: "fixture", instruction, approve: () => "allow" };

function summary(events) {
  assert.ok(events.every((event) => validateRunEvent(event)));
  const transcript = new Transcript();
  for (const event of events) transcript.append(event);
  return transcript.latestTurn();
}

for (const [label, steps, request, status, state, checkStatus] of [
  ["no changes", [batch(read), final], "Read note.txt.", "completed", "unchanged", undefined],
  ["arbitrary exit zero", [batch(read, patch, unrelated), final], "Edit note.txt.", "completed", "changed_unverified", undefined],
  ["relevant post-edit check", [batch(read, patch, check), final], instruction, "completed", "changed_verified", "passed"],
  ["passing pre-edit check", [batch(check, read, patch), final], instruction, "blocked", "blocked_or_interrupted", "stale"],
  ["mandatory failure despite another exit zero", [batch(read, patch, check, unrelated), final], instruction, "blocked", "blocked_or_interrupted", "failed"],
  ["unrelated recorded nonzero exit", [batch(read, patch, check,
    call("run", { command: "node", args: ["-e", "process.exit(2)"] }), check), final],
    instruction, "completed", "changed_verified", "passed"],
]) test(`work summary distinguishes ${label}`, async (t) => {
  const paths = await fixture(t, label.includes("pre-edit") ? ["before\n"] :
    label.includes("mandatory failure") ? ["before\n"] : undefined);
  const app = await paths.open(new ScriptedProvider(steps));
  t.after(() => app.close());
  const result = await app.runTurn({ ...input, instruction: request });
  const events = await app.readHistory(input.sessionId);
  const latest = summary(events);
  assert.equal(result.status, status);
  assert.equal(latest.work.state, state);
  assert.equal(latest.work.checks[0]?.status, checkStatus);
  assert.equal(latest.work.files.includes("note.txt"), label !== "no changes");
  assert.deepEqual(result.work, latest.work);
  if (status === "blocked" || state === "changed_unverified") assert.match(latest.work.nextStep, /check/i);
  if (label === "unrelated recorded nonzero exit") assert.match(latest.commands.join("\n"), /exit 2/);
  const observed = events.find(({ type, data }) => type === "tool-result" && data.checkEvidence)?.data.checkEvidence;
  if (label === "relevant post-edit check") {
    const edit = events.find(({ type, data }) => type === "tool-result" && JSON.parse(data.result).changed === true);
    assert.deepEqual(observed.inputs.map(({ path, editId }) => [path, editId]), [["note.txt", edit.id]]);
  }
  if (label === "passing pre-edit check") assert.equal(observed.inputs[0].editId, undefined);
  if (label === "arbitrary exit zero") assert.equal(observed, undefined);
});

test("a check cannot verify an edited path outside its declared scope", async (t) => {
  const paths = await fixture(t, ["before\n"]);
  const app = await paths.open(new ScriptedProvider([batch(
    call("write", { path: "other.txt", content: "synthetic\n" }), check,
  ), final]));
  t.after(() => app.close());
  const result = await app.runTurn({ ...input, instruction: instruction.replace("Edit note.txt", "Create other.txt") });
  assert.equal(result.work.state, "changed_unverified");
  assert.deepEqual(result.work.files, ["other.txt"]);
  assert.equal(result.work.checks[0].status, "passed");
});

test("overlapping mandatory checks do not verify an edit when one fails", async (t) => {
  const paths = await fixture(t);
  await writeFile(join(paths.workspace, "second.test.cjs"), `
    require("node:test")("second acceptance check", () => {
      require("node:assert/strict").equal(require("node:fs").readFileSync("note.txt", "utf8"), "before\\n");
    });
  `);
  const secondCheck = call("run", { command: "node", args: ["--test", "second.test.cjs"] });
  const app = await paths.open(new ScriptedProvider([batch(read, patch, check, secondCheck), final]));
  t.after(() => app.close());
  const result = await app.runTurn({ ...input,
    instruction: instruction + "\nVerify note.txt with `node --test second.test.cjs`.",
  });
  const latest = summary(await app.readHistory(input.sessionId));
  assert.equal(result.status, "blocked");
  assert.deepEqual(latest.work.checks.map(({ status }) => status), ["passed", "failed"]);
  assert.equal(latest.work.verification, "unverified");
  assert.match(workLines(latest.work).join("\n"), /verification: unverified/);
});

test("unknown run retry guard equates omitted cwd and the explicit workspace root", () => {
  const target = { command: "node", args: ["--test"] };
  for (const [recorded, retry] of [[target, { ...target, cwd: "." }], [{ ...target, cwd: "." }, target]]) {
    const evidence = new WorkEvidence(undefined);
    const event = { sessionId: "work", turnId: "turn", callId: "check" };
    evidence.record({ ...event, id: "intent", type: "tool-intent", data: { toolName: "run", target: recorded } });
    evidence.record({ ...event, id: "result", type: "tool-result", data: { result: '{"ok":false,"code":"outcome_unknown"}' } });
    assert.equal(evidence.uncertainTarget("run", retry), true);
    assert.equal(evidence.uncertainTarget("run", { ...target, cwd: "subdir" }), false);
  }
});

test("a later edit invalidates a check even if subsequent edits restore the same bytes", async (t) => {
  const paths = await fixture(t);
  const app = await paths.open(new ScriptedProvider([batch(read, patch, check, call("patch", {
    path: "note.txt", expectedHash: hash("after\n"), oldText: "after", newText: "before",
  }), patch), final]));
  t.after(() => app.close());
  const result = await app.runTurn(input);
  assert.equal(await readFile(join(paths.workspace, "note.txt"), "utf8"), "after\n");
  assert.equal(result.status, "blocked");
  assert.equal(result.work.checks[0].status, "stale");
  assert.equal(result.work.verification, "unverified");
});

test("empty response preserves observed edit and exit without inventing a model reply", async (t) => {
  const paths = await fixture(t);
  const app = await paths.open(new ScriptedProvider([batch(read, patch, unrelated), [done]]));
  t.after(() => app.close());
  const result = await app.runTurn({ ...input, instruction: "Edit note.txt." });
  const events = await app.readHistory(input.sessionId);
  assert.equal(result.reason, "empty_response");
  assert.equal(result.status, "blocked");
  assert.equal(result.answer, "");
  assert.ok(!events.some(({ type }) => type === "delta"));
  const latest = summary(events);
  assert.equal(latest.work.state, "blocked_or_interrupted");
  assert.deepEqual(latest.work.files, ["note.txt"]);
  assert.equal(latest.work.verification, "unverified");
  assert.equal(latest.exits, 1);
  assert.match(latest.work.nextStep, /review.*run/i);
  assert.match(workLines(latest.work).join("\n"), /Blocked or interrupted[\s\S]*verification: unverified[\s\S]*Next:/);
  assert.equal(await readFile(join(paths.workspace, "note.txt"), "utf8"), "after\n");
});

test("cancelled mandatory check is not a failed completed check", { timeout: 10000 }, async (t) => {
  const paths = await fixture(t);
  await writeFile(join(paths.workspace, "check.test.cjs"), `
    require("node:test")("slow check", async () => {
      console.log("check started");
      await new Promise((resolve) => setTimeout(resolve, 60000));
    });
  `);
  const app = await paths.open(new ScriptedProvider([batch(read, patch, check)]));
  t.after(() => app.close());
  const controller = new AbortController();
  const result = await app.runTurn({ ...input, signal: controller.signal, budget: { commandTimeoutMs: 5000 }, onEvent({ type, data }) {
    if (type === "tool-output" && data.text.includes("check started")) controller.abort();
  } });
  assert.equal(result.status, "cancelled");
  const events = await app.readHistory(input.sessionId);
  const latest = summary(events);
  assert.equal(latest.work.state, "blocked_or_interrupted");
  assert.equal(latest.work.checks[0].status, "cancelled");
  assert.match(latest.work.nextStep, /check/i);
  assert.ok(events.some(({ type, data }) => type === "tool-output" && data.text.includes("check started")));
});

test("a check whose result was not journalled remains unknown on resume and does not replay", async (t) => {
  const paths = await fixture(t);
  const first = await paths.open(new ScriptedProvider([batch(read, patch, check)]));
  const append = first.store.appendEvents.bind(first.store);
  t.mock.method(first.store, "appendEvents", (session, turn, events) => {
    if (events.some(({ type, data }) => type === "tool-result" && data.checkEvidence)) throw new Error("fixture lost check result");
    return append(session, turn, events);
  });
  await assert.rejects(() => first.runTurn(input), /Could not append turn event/);
  first.close();
  const provider = new ScriptedProvider([batch(check), final]);
  const reopened = await paths.open(provider);
  t.after(() => reopened.close());
  const paused = await reopened.resumeTurn({ sessionId: input.sessionId });
  assert.equal(paused.reason, "command_outcome_unknown");
  assert.equal(paused.work.checks[0].status, "unknown");
  assert.equal(paused.work.unknownEffects, true);
  assert.equal(provider.requests.length, 0);
  const stopped = await reopened.resumeTurn({ sessionId: input.sessionId, recoverCommand: () => "skip",
    approve: () => assert.fail("unknown command was offered for replay") });
  assert.equal(stopped.work.state, "blocked_or_interrupted");
  assert.equal(stopped.work.checks[0].status, "unknown");
  const events = await reopened.readHistory(input.sessionId);
  assert.equal(events.filter(({ type, data }) => type === "tool-intent" && data.toolName === "run").length, 1);
  const latest = summary(events);
  assert.equal(latest.exits, 0);
  assert.match(latest.work.nextStep, /do not replay/);
});

test("long partial edit keeps plan, evidence and budget after approval pause and reopen", async (t) => {
  const paths = await fixture(t);
  const first = await paths.open(new ScriptedProvider([
    batch(call("search", {})), batch(read), batch(patch), batch(read), batch(check),
  ]));
  const paused = await first.runTurn({ ...input, approve: () => "pending" });
  const before = await first.readHistory(input.sessionId);
  first.close();
  assert.equal(paused.reason, "approval_required");
  assert.equal(before.at(-1).type, "execution-checkpoint");
  assert.equal(before.at(-1).data.work.checks[0].status, "not_run");
  assert.match(paused.work.nextStep, /\/resume/i);
  const plan = before[0].data.plan;
  assert.equal(plan.objective, instruction);
  assert.deepEqual(plan.constraints, ["Keep the work local."]);
  assert.deepEqual(plan.checks[0].paths, ["note.txt"]);
  const provider = new ScriptedProvider([final]);
  const reopened = await paths.open(provider);
  t.after(() => reopened.close());
  const resumed = await reopened.resumeTurn({ sessionId: input.sessionId, approve: input.approve });
  assert.equal(resumed.turnId, paused.turnId);
  assert.equal(resumed.rounds, paused.rounds + 1);
  assert.equal(resumed.calls, paused.calls);
  const after = await reopened.readHistory(input.sessionId);
  assert.deepEqual(after.slice(0, before.length), before);
  assert.equal(after.filter(({ type, data }) => type === "tool-intent" && data.toolName === "patch").length, 1);
  assert.equal(after.filter(({ type, data }) => type === "tool-intent" && data.toolName === "run").length, 1);
  assert.ok(provider.requests[0].messages.some(({ role, content }) => role === "user" && content === instruction));
  assert.equal(summary(after).work.state, "changed_verified");
});

test("a linked continuation cannot reuse a check after the checked bytes drift", async (t) => {
  const paths = await fixture(t);
  const first = await paths.open(new ScriptedProvider([batch(read, patch, check), final]));
  const parent = await first.runTurn({ ...input, budget: { modelRounds: 2 } });
  assert.equal(parent.reason, "model_round_budget");
  assert.equal(parent.work.verification, "verified");
  first.close();
  await writeFile(join(paths.workspace, "note.txt"), "external edit\n");
  const provider = new ScriptedProvider([final]);
  const reopened = await paths.open(provider);
  t.after(() => reopened.close());
  const continued = await reopened.continueTurn({ ...input, instruction: "Continue the original objective." }, { provider }, parent.turnId);
  assert.equal(continued.status, "blocked");
  assert.equal(continued.work.checks[0].status, "stale");
  assert.deepEqual(continued.work.files, ["note.txt"]);
  assert.ok(provider.requests[0].messages.some(({ role, content }) => role === "user" && content === instruction));
});

test("legacy journal completion remains readable without inferring verification", () => {
  const fixtures = [
    { type: "start", data: { instruction: "Edit note.txt.", workspace: ".", profile: "personal", provider: "scripted", model: "fixture" } },
    { type: "tool-call", callId: "edit", data: { toolName: "patch", argumentsRaw: "{}" } },
    { type: "tool-result", callId: "edit", data: { result: JSON.stringify({ ok: true, verified: true, changed: true, path: "note.txt" }) } },
    { type: "tool-call", callId: "run", data: { toolName: "run", argumentsRaw: "{}" } },
    { type: "tool-result", callId: "run", data: { result: JSON.stringify({ command: "node", ok: true, exitCode: 0 }) } },
    { type: "complete", data: { status: "completed", reason: "final_answer", calls: 2, rounds: 2 } },
  ].map((event, index) => ({ ...event, id: String(index), turnId: "old", sessionId: "old" }));
  const latest = summary(fixtures);
  assert.deepEqual(latest.files, ["note.txt"]);
  assert.equal(latest.exits, 1);
  assert.equal(latest.work, undefined);
});
