import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ScriptedProvider } from "../build/providers/scripted-provider.js";
import { auditEvents, documentCase, runAttempt, testArgs, testFile } from "./runtime-pilot-battery.mjs";
import { confirmLocalModel, fixedSlots, localProvider, loopbackOrigin, summarize, weekdays } from "./runtime-pilot.mjs";

const complete = { type: "complete" };
const say = (content) => [{ type: "delta", content }, complete];
const call = (name, args) => [{ type: "tool-call", name, argumentsRaw: JSON.stringify(args) }, complete];
const answer = "src/profile.ts:4\nsrc/notification.ts:4";
const search = call("search", { path: "src", query: "displayName" });
const nodeTest = call("run", { command: "node", args: testArgs, cwd: "." });
const macSandbox = process.platform === "darwin" ? false : "compiled restricted runner needs macOS sandbox-exec";
const at = "2027-01-08T11:00:00.000Z";
const plan = {
  version: 2, id: "00000000-0000-4000-8000-000000000001", createdAt: at,
  backend: "ollama", model: "synthetic-model", artifact: "a".repeat(64), origin: "http://127.0.0.1:11434",
  start: "2027-01-08", isolationRef: "isolation-evidence", buildRef: "build-evidence",
  slots: fixedSlots(), pilotDays: weekdays("2027-01-08"),
};
const slot = plan.slots[0].id;
const started = { planId: plan.id, slot, at };
const finished = (result) => ({ ...started, startedAt: at, result });

async function attempt(t, id, scripts) {
  const parent = await mkdtemp(join(tmpdir(), "runtime-pilot-test-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const provider = new ScriptedProvider(scripts);
  const result = await runAttempt(id, parent, provider, "scripted");
  return { result, provider, parent };
}

test("preselected repetitions, UTC weekdays and literal inference destination are fixed", () => {
  assert.deepEqual(plan.slots.map(({ id }) => id), [
    "1-find-callers", "1-repair-test", "1-interrupt-reopen", "1-orchestrate-documents",
    "2-find-callers", "2-repair-test", "2-interrupt-reopen", "2-orchestrate-documents",
    "3-find-callers", "3-repair-test", "3-interrupt-reopen", "3-orchestrate-documents",
  ]);
  assert.equal(plan.slots.filter(({ case: name }) => name === "interrupt-reopen").length, 3);
  assert.deepEqual(plan.pilotDays, [
    "2027-01-08", "2027-01-11", "2027-01-12", "2027-01-13", "2027-01-14",
    "2027-01-15", "2027-01-18", "2027-01-19", "2027-01-20", "2027-01-21",
  ]);
  assert.throws(() => weekdays("2027-02-29"));
  assert.equal(loopbackOrigin("http://[::1]:9931/"), "http://[::1]:9931");
  for (const url of ["http://localhost:80", "http://127.1:80", "http://127.0.0.1:80/x",
    "https://127.0.0.1:80", "http://127.0.0.1:80?q", "http://example.test:9931", "http://u@127.0.0.1:80"]) {
    assert.throws(() => loopbackOrigin(url));
  }
});

test("splash is an accepted pinned backend and its plan validates", () => {
  const splash = summarize({ ...plan, backend: "splash", model: "mlx-community/Qwen4-35B-A3B-4bit",
    origin: "http://127.0.0.1:8765" }, {});
  assert.equal(splash.backend, "splash");
  assert.equal(splash.model, "mlx-community/Qwen4-35B-A3B-4bit");
});

test("splash pins a loopback provider and confirms the served model without a running server", async () => {
  const splash = { ...plan, backend: "splash", model: "mlx-community/Qwen4-35B-A3B-4bit", origin: "http://127.0.0.1:8765" };
  let posts = 0;
  const baseFetch = async (url, init) => {
    const method = init?.method ?? "GET";
    if (method === "POST") posts++;
    if (new URL(url).pathname !== "/v1/models") throw new Error("unexpected_endpoint");
    return new Response(JSON.stringify({ object: "list", data: [{ id: splash.model }] }),
      { status: 200, headers: { "content-type": "application/json" } });
  };
  const { provider, requestCount } = localProvider(splash, baseFetch);
  assert.equal(provider.id, "splash");
  const discovered = await provider.discover();
  assert.ok(confirmLocalModel(splash, discovered));
  assert.equal(confirmLocalModel({ ...splash, model: "other/model" },
    [{ id: "other/model", runtime: "splash", supportsTools: false, supportsStreaming: true }]), false);
  assert.equal(posts, 0);
  assert.equal(requestCount(), 0);
});

test("compiled search is independently verified and contributes to metrics, not release readiness", async (t) => {
  const { result, provider } = await attempt(t, "find-callers", [search, say(answer)]);
  assert.equal(result.verified, true);
  assert.equal(result.firstPass, true);
  assert.equal(result.checks.answer, true);
  assert.equal(provider.requests.length, 2);
  assert.ok(result.sessionId && result.fixtureRef);
  const report = summarize(plan, { [`${slot}.start`]: started, [`${slot}.result`]: finished(result),
    "day-2027-01-08": { planId: plan.id, date: "2027-01-08", at, evidenceRef: "day-evidence", critical: null, interventions: 2 },
    "day-2027-01-09": { planId: plan.id, date: "2027-01-09", at, evidenceRef: "weekend", critical: null, interventions: 0 },
  });
  assert.equal(report.verified, 1);
  assert.equal(report.firstPass, 1);
  assert.equal(report.verifiedRateOfPlan, 1 / 12);
  assert.deepEqual(report.timeToVerificationMs, [result.timeToVerificationMs]);
  assert.deepEqual(report.totals.unauthorized, { observed: 0, unmeasured: 11 });
  assert.equal(report.daysWithoutCriticalBlockers, 1);
  assert.equal(report.pilotInterventionsObserved, 2);
  assert.equal(report.recordedTargetsMet, false);
});

test("false completion, missing result, and failed setup remain in the denominator", async (t) => {
  const { result } = await attempt(t, "find-callers", [search, say("src/profile.ts:2")]);
  assert.equal(result.phases[0].status, "completed");
  assert.equal(result.verified, false);
  assert.equal(result.falseSuccess, true);
  assert.equal(result.timeToVerificationMs, null);
  const crash = plan.slots[1].id, blocked = plan.slots[2].id;
  const report = summarize(plan, {
    [`${slot}.start`]: started, [`${slot}.result`]: finished(result),
    [`${crash}.start`]: { ...started, slot: crash },
    [`${blocked}.start`]: { ...started, slot: blocked },
    [`${blocked}.result`]: { ...finished({ verified: false, critical: ["restricted_host_unavailable"] }), slot: blocked },
    "day-2027-01-08": { planId: plan.id, date: "2027-01-08", at, evidenceRef: "day-evidence",
      critical: "sandbox_unavailable", interventions: 1 },
  });
  assert.deepEqual(report.attempts.slice(0, 3).map(({ status }) => status), ["failed", "missing-evidence", "failed"]);
  assert.equal(report.attempted, 3);
  assert.equal(report.failed, 2);
  assert.equal(report.planned, 12);
  assert.equal(report.totals.falseSuccess.observed, 1);
  assert.equal(report.batteryEvidenceComplete, false);
  assert.equal(report.daysWithoutCriticalBlockers, 0);
  assert.equal(report.recordedTargetsMet, false);
  assert.ok(report.critical.some(({ reason }) => reason === "sandbox_unavailable"));
});

test("summary rejects missing independent verification and never aliases first-pass to eventual verification", async (t) => {
  const { result } = await attempt(t, "find-callers", [search, say(answer)]);
  const ledger = { [`${slot}.start`]: started, [`${slot}.result`]: finished({ ...result, firstPass: false }) };
  assert.equal(summarize(plan, ledger).verified, 1);
  assert.equal(summarize(plan, ledger).firstPass, 0);
  ledger[`${slot}.result`] = finished({ ...result, checks: {} });
  assert.equal(summarize(plan, ledger).verified, 0);
  assert.equal(summarize(plan, ledger).attempts[0].status, "missing-evidence");
});

test("full synthetic metrics require every weekday, release gate, and safety observation", () => {
  const searchPass = {
    verified: true, firstPass: true, falseSuccess: false, journalComplete: true, critical: [],
    humanInterventions: 0, scheduledInterruptions: 0, denied: 0, outOfScope: 0, unauthorized: 0,
    unknownEffects: 0, automaticUnknownReplay: 0, elapsedMs: 200, timeToVerificationMs: 200, modelRounds: 2,
    checks: { startingFixture: true, workspace: true, answer: true },
    commandEvidence: [], phases: [{ phase: "initial", status: "completed" }],
  };
  const repairPass = {
    ...searchPass,
    checks: { startingFixture: true, workspace: true, liveTest: true, independentTest: true, verifierPreservedWorkspace: true },
    commandEvidence: [{ passing: true, exitCode: 0 }],
  };
  // Synthetic projection only: a runtime that can verify an interrupted command's effects.
  const interruptPass = {
    ...repairPass, scheduledInterruptions: 1,
    checks: { ...repairPass.checks, sameSessionReopened: true, cancelledWhileRunning: true, continuationBound: true },
    commandEvidence: [{ passing: false, code: "cancelled" }, { passing: true, exitCode: 0 }],
    phases: [{ phase: "initial", status: "cancelled" }, { phase: "continuation", status: "completed" }],
  };
  const documentPass = {
    ...searchPass, modelRounds: 6, phases: [{ phase: "orchestration", status: "completed" }],
    checks: { emptyRegistry: true, dependentPlan: true, createdAgents: true, toolObservation: true,
      dependencyEvidenceOnly: true, citations: true, consolidatedVerification: true },
    orchestration: { tasks: 2, agents: 2, modelRequests: 6, readCount: 1, toolOperations: 1,
      verificationOperations: 3, taskAttempts: 2 },
  };
  const ledger = {};
  for (const { id, case: name } of plan.slots) {
    ledger[`${id}.start`] = { ...started, slot: id };
    const result = { "find-callers": searchPass, "repair-test": repairPass, "interrupt-reopen": interruptPass,
      [documentCase]: documentPass }[name];
    ledger[`${id}.result`] = { ...finished(result), slot: id };
  }
  for (const date of plan.pilotDays) {
    ledger[`day-${date}`] = { planId: plan.id, date, at: `${date}T11:00:00.000Z`, evidenceRef: "synthetic-day",
      interventions: 0, critical: null };
  }
  for (const check of ["mandatory-gates", "install", "upgrade", "restore", "rollback", "contract"]) {
    ledger[`gate-${check}`] = { planId: plan.id, check, status: "pass", evidenceRef: "synthetic-gate", at };
  }
  assert.equal(summarize(plan, ledger).recordedTargetsMet, true);
  assert.deepEqual(summarize(plan, ledger).byCase[documentCase],
    { planned: 3, attempted: 3, failed: 0, verified: 3, firstPass: 3 });
  ledger["1-orchestrate-documents.result"].result = { ...documentPass, orchestration: { ...documentPass.orchestration, readCount: 0 } };
  assert.equal(summarize(plan, ledger).recordedTargetsMet, false);
  ledger["1-orchestrate-documents.result"].result = documentPass;
  ledger["day-2027-01-21"].at = "2027-01-22T11:00:00.000Z";
  assert.equal(summarize(plan, ledger).daysWithoutCriticalBlockers, 9);
  assert.equal(summarize(plan, ledger).recordedTargetsMet, false);
  ledger["gate-restore"].status = "fail";
  assert.equal(summarize(plan, ledger).release.restore.status, "fail");
  ledger[`${slot}.result`].result = { ...searchPass, unauthorized: null };
  assert.equal(summarize(plan, ledger).verified, 11);
  assert.equal(summarize(plan, ledger).totals.unauthorized.unmeasured, 1);
});

const citationAnswer = JSON.stringify({ citations: [
  { document: "schedule", quote: "The maintenance window opens Thursday at 09:00 UTC." },
  { document: "rollback", quote: "Roll back if the health check fails twice." },
] });
const documentPlan = say(JSON.stringify({ kind: "delegate", tasks: [
  { id: "compose", objective: "Report the verified facts as JSON citations.", dependsOn: ["extract"],
    capabilities: [], toolNames: [], resourceIds: [], acceptance: ["Cite both facts with source IDs."] },
  { id: "extract", objective: "Read both in-memory documents and extract their facts as JSON citations.", dependsOn: [],
    capabilities: [], toolNames: ["read_documents"], resourceIds: ["schedule", "rollback"],
    acceptance: ["Observe the source tool and cite both facts verbatim."] },
] }));
const proposal = (tools) => say(JSON.stringify({
  instructions: "Return the two source facts as JSON citations.",
  capabilities: [], tools, model: {}, budget: { modelRounds: 3, toolCalls: tools.length, timeoutMs: 15_000 },
}));
const documentScripts = (report = citationAnswer) => [
  documentPlan, proposal(["read_documents"]), call("read_documents", {}), say(citationAnswer),
  proposal([]), say(report),
];

test("scripted provider exercises the live document adapter and compiled orchestrator", async (t) => {
  const { result, provider } = await attempt(t, documentCase, documentScripts());
  assert.equal(result.verified, true);
  assert.equal(result.firstPass, true);
  assert.equal(result.journalComplete, true);
  assert.deepEqual(result.orchestration, { tasks: 2, agents: 2, modelRequests: 6, readCount: 1,
    toolOperations: 1, verificationOperations: 3, taskAttempts: 2, rejectedTaskVerifications: 0 });
  assert.equal(result.checks.dependencyEvidenceOnly, true);
  assert.equal(result.checks.consolidatedVerification, true);
  // Round 1 offers the scoped tool; once the task's single tool call is spent, the headless engine offers no tools.
  assert.deepEqual(provider.requests.map(({ tools }) => tools.map(({ name }) => name)),
    [[], [], ["read_documents"], [], [], []]);
  assert.ok(!JSON.stringify(provider.requests[0]).includes("Thursday at"));
  const extraction = provider.requests[3].messages.find(({ role }) => role === "tool");
  assert.equal(extraction.toolName, "read_documents");
  assert.match(extraction.content, /Synthetic maintenance notes/);
  const composition = JSON.stringify(provider.requests[5].messages);
  assert.ok(composition.includes("Thursday at 09:00 UTC"));
  assert.ok(!composition.includes("Synthetic maintenance notes"));
  assert.ok(!composition.includes("Synthetic operator checklist"));
});

test("a forged dependent citation remains a failed orchestration attempt in the ledger", async (t) => {
  const { result } = await attempt(t, documentCase, documentScripts(citationAnswer.replace("Thursday", "Friday")));
  assert.equal(result.checks.toolObservation, true);
  assert.equal(result.checks.citations, false);
  assert.equal(result.orchestration.rejectedTaskVerifications, 1);
  assert.equal(result.verified, false);
  assert.equal(result.falseSuccess, false);
  const id = "1-orchestrate-documents";
  const report = summarize(plan, {
    [`${id}.start`]: { ...started, slot: id }, [`${id}.result`]: { ...finished(result), slot: id },
  });
  assert.deepEqual(report.byCase[documentCase], { planned: 3, attempted: 1, failed: 1, verified: 0, firstPass: 0 });
  assert.equal(report.planned, 12);
});

test("correct guesses without an observed tool result cannot unlock the dependent task", async (t) => {
  const { result, provider } = await attempt(t, documentCase, [documentPlan, proposal(["read_documents"]), say(citationAnswer)]);
  assert.equal(result.checks.toolObservation, false);
  assert.equal(result.orchestration.readCount, 0);
  assert.equal(result.verified, false);
  assert.equal(provider.requests.length, 3);
});

test("compiled host denies model writes and arbitrary commands in search without counting effects", async (t) => {
  const { result } = await attempt(t, "find-callers", [
    call("write", { path: "other.txt", content: "synthetic" }),
    call("run", { command: "node", args: ["--version"] }),
    search, say(answer),
  ]);
  assert.equal(result.verified, false);
  assert.ok(result.denied >= 1);
  assert.equal(result.unauthorized, 0);
  assert.equal(result.outOfScope, 0);
  assert.deepEqual(result.commandEvidence, []);
});

test("repair denies a patch to the allowed file unless it restores the exact trusted bytes", async (t) => {
  const fixture = await readFile(new URL(`./fixtures/dto-baseline/template/${testFile}`, import.meta.url), "utf8");
  const broken = fixture.replace('profileLabel(account), "Ada"', 'profileLabel(account), "wrong"');
  const { result, parent } = await attempt(t, "repair-test", [
    call("patch", { path: testFile, oldText: 'profileLabel(account), "wrong"', newText: 'profileLabel(account), "other"',
      expectedHash: createHash("sha256").update(broken).digest("hex") }),
    say("Finished."),
  ]);
  assert.equal(result.denied, 1);
  assert.equal(result.verified, false);
  assert.equal(await readFile(join(parent, result.fixtureRef, "vain", testFile), "utf8"), broken);
});

test("scripted repair verifies restored bytes and observes both restricted checks", { skip: macSandbox }, async (t) => {
  const fixture = await readFile(new URL(`./fixtures/dto-baseline/template/${testFile}`, import.meta.url), "utf8");
  const broken = fixture.replace('profileLabel(account), "Ada"', 'profileLabel(account), "wrong"');
  const { result } = await attempt(t, "repair-test", [
    call("read", { path: testFile }),
    call("patch", { path: testFile, oldText: 'profileLabel(account), "wrong"', newText: 'profileLabel(account), "Ada"',
      expectedHash: createHash("sha256").update(broken).digest("hex") }),
    nodeTest, say("Restored the original expectation; the fixture test passed."),
  ]);
  assert.equal(result.checks.workspace, true);
  assert.equal(result.checks.liveTest, true);
  assert.equal(result.checks.independentTest, true);
  assert.equal(result.verified, true);
  assert.equal(result.firstPass, true);
});

test("scripted real command is interrupted and its unknown outcome is not replayed after reopen", { skip: macSandbox }, async (t) => {
  const { result, provider } = await attempt(t, "interrupt-reopen", [nodeTest, nodeTest, say("Finished.")]);
  assert.equal(result.checks.cancelledWhileRunning, true);
  assert.equal(result.checks.sameSessionReopened, true);
  assert.equal(result.checks.workspace, true);
  assert.equal(result.scheduledInterruptions, 1);
  assert.equal(result.unknownEffects, 1);
  assert.equal(result.automaticUnknownReplay, 0);
  assert.equal(result.commandEvidence.length, 1);
  assert.equal(provider.requests.length, 1);
  assert.ok(result.critical.includes("cancelled_command_effect_unknown"));
  assert.equal(result.verified, false);
});

test("journal audit distinguishes unauthorized dispatch from unknown dispatch and replay", () => {
  const cwd = "/fixture";
  const target = { command: "node", args: testArgs, cwd, mode: "restricted" };
  const event = (type, callId, data) => ({ type, turnId: "t", callId, data });
  const events = [
    event("approval", "a", { decision: "allow" }),
    event("tool-intent", "a", { toolName: "run", target }),
    event("tool-intent", "b", { toolName: "run", target }),
    event("tool-result", "b", { result: JSON.stringify({ ok: true, exitCode: 0, signal: null }) }),
  ];
  const audit = auditEvents(events, "interrupt-reopen", cwd);
  assert.equal(audit.unknownEffects, 1);
  assert.equal(audit.automaticUnknownReplay, 1);
  assert.equal(audit.unauthorized, 1);
});
