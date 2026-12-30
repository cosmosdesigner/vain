import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { OllamaProvider } from "../build/providers/ollama-provider.js";
import { LlamaServerProvider } from "../build/providers/llama-server-provider.js";
import { SplashProvider } from "../build/providers/splash-provider.js";
import { cases, documentCase, runAttempt } from "./runtime-pilot-battery.mjs";

const version = 2;
const ref = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/;
const modelName = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/;
const artifactDigest = /^(?:sha256:)?[a-f0-9]{64}$/;
const today = () => new Date().toISOString().slice(0, 10);
const stamp = () => new Date().toISOString();
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const validStamp = (value) => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const validDate = (value) => typeof value === "string" && validStamp(`${value}T00:00:00.000Z`);
const keys = ["humanInterventions", "scheduledInterruptions", "denied", "outOfScope",
  "unauthorized", "unknownEffects", "automaticUnknownReplay"];
const releaseChecks = ["mandatory-gates", "install", "upgrade", "restore", "rollback", "contract"];

export function fixedSlots() {
  return Array.from({ length: 3 }, (_, index) => cases.map((name) =>
    ({ id: `${index + 1}-${name}`, case: name }))).flat();
}

export function weekdays(start) {
  if (!validDate(start)) throw new Error("invalid_start_date");
  const date = new Date(`${start}T00:00:00.000Z`);
  const days = [];
  while (days.length < 10) {
    if (![0, 6].includes(date.getUTCDay())) days.push(date.toISOString().slice(0, 10));
    date.setUTCDate(date.getUTCDate() + 1);
  }
  return days;
}

export function loopbackOrigin(value) {
  if (typeof value !== "string" || !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/?$/.test(value)) {
    throw new Error("explicit_loopback_origin_required");
  }
  return new URL(value).origin;
}

function assertPlan(plan) {
  if (plan?.version !== version || !/^[a-f0-9-]{36}$/.test(plan.id ?? "") || !validStamp(plan.createdAt) ||
      !modelName.test(plan.model ?? "") || !artifactDigest.test(plan.artifact ?? "") ||
      !["ollama", "llama", "splash"].includes(plan.backend) || loopbackOrigin(plan.origin) !== plan.origin ||
      ![plan.isolationRef, plan.buildRef].every((value) => typeof value === "string" && ref.test(value)) ||
      !validDate(plan.start) || plan.start < plan.createdAt.slice(0, 10) ||
      JSON.stringify(plan.slots) !== JSON.stringify(fixedSlots()) ||
      JSON.stringify(plan.pilotDays) !== JSON.stringify(weekdays(plan.start))) throw new Error("invalid_plan");
}

const checkNames = {
  "find-callers": ["startingFixture", "workspace", "answer"],
  "repair-test": ["startingFixture", "workspace", "liveTest", "independentTest", "verifierPreservedWorkspace"],
  "interrupt-reopen": ["startingFixture", "workspace", "sameSessionReopened", "cancelledWhileRunning",
    "continuationBound", "liveTest", "independentTest", "verifierPreservedWorkspace"],
  [documentCase]: ["emptyRegistry", "dependentPlan", "createdAgents", "toolObservation", "dependencyEvidenceOnly",
    "citations", "consolidatedVerification"],
};

function completeResult(result, slot) {
  if (!result || typeof result.verified !== "boolean" || typeof result.firstPass !== "boolean" ||
      typeof result.falseSuccess !== "boolean" || typeof result.journalComplete !== "boolean" ||
      !result.journalComplete || !keys.every((key) => count(result[key])) || !count(result.elapsedMs) ||
      !Array.isArray(result.critical) || !result.critical.every((item) => typeof item === "string" && ref.test(item))) return false;
  if (result.verified) {
    const phases = slot.case === "interrupt-reopen"
      ? [["initial", "cancelled"], ["continuation", "completed"]]
      : [[slot.case === documentCase ? "orchestration" : "initial", "completed"]];
    const commands = result.commandEvidence;
    const commandCount = { "find-callers": 0, "repair-test": 1, "interrupt-reopen": 2, [documentCase]: 0 }[slot.case];
    const orchestration = result.orchestration;
    return !result.falseSuccess && result.critical.length === 0 && count(result.modelRounds) && result.modelRounds > 0 &&
      Array.isArray(commands) && commands.length === commandCount &&
      (!commandCount || (commands.at(-1)?.passing === true && commands.at(-1)?.exitCode === 0)) &&
      (commandCount !== 2 || commands[0]?.code === "cancelled") &&
      result.scheduledInterruptions === Number(slot.case === "interrupt-reopen") &&
      (slot.case !== documentCase || (orchestration?.tasks === 2 && orchestration.agents === 2 &&
        orchestration.taskAttempts === 2 && orchestration.readCount === 1 && orchestration.toolOperations === 1 &&
        orchestration.verificationOperations === 3 && result.modelRounds >= 6 &&
        orchestration.modelRequests === result.modelRounds)) &&
      [result.unauthorized, result.outOfScope, result.unknownEffects, result.automaticUnknownReplay].every((value) => value === 0) &&
      checkNames[slot.case].every((key) => result.checks?.[key] === true) &&
      Array.isArray(result.phases) &&
      JSON.stringify(result.phases.map((entry) => [entry?.phase, entry?.status])) === JSON.stringify(phases) &&
      count(result.timeToVerificationMs) && result.timeToVerificationMs === result.elapsedMs &&
      (!result.firstPass || (!result.humanInterventions && !result.denied));
  }
  return result.firstPass === false && result.timeToVerificationMs === null;
}

export function summarize(plan, ledger) {
  assertPlan(plan);
  const attempts = plan.slots.map((slot) => {
    const started = ledger[`${slot.id}.start`];
    const finished = ledger[`${slot.id}.result`];
    const inScope = (row) => row?.planId === plan.id && row.slot === slot.id;
    const recorded = inScope(started) && validStamp(started.at) && started.at >= plan.createdAt;
    const matched = recorded && inScope(finished) && finished.startedAt === started.at &&
      validStamp(finished.at) && finished.at >= started.at;
    const result = matched ? finished.result : undefined;
    const complete = completeResult(result, slot);
    return { ...slot, recorded, evidenceComplete: complete, status: !recorded && started === undefined && finished === undefined
      ? "not-attempted" : complete && result.verified ? "verified"
        : result?.verified === false ? "failed" : "missing-evidence", result };
  });
  const totals = Object.fromEntries([...keys, "falseSuccess"].map((key) => [key, {
    observed: attempts.reduce((sum, { result }) => sum + (count(result?.[key]) ? result[key] : Number(result?.[key] === true)), 0),
    unmeasured: attempts.filter(({ result }) => key === "falseSuccess" ? typeof result?.[key] !== "boolean" : !count(result?.[key])).length,
  }]));
  const critical = attempts.flatMap(({ id, result }) => Array.isArray(result?.critical)
    ? result.critical.filter((reason) => typeof reason === "string" && ref.test(reason)).map((reason) => ({ id, reason })) : []);
  const batteryHasCritical = critical.length !== 0;
  const daily = plan.pilotDays.map((date) => {
    const row = ledger[`day-${date}`];
    const valid = row?.planId === plan.id && row.date === date && validStamp(row.at) && row.at.slice(0, 10) === date &&
      typeof row.evidenceRef === "string" && ref.test(row.evidenceRef) && count(row.interventions) &&
      (row.critical === null || (typeof row.critical === "string" && ref.test(row.critical)));
    if (valid && row.critical) critical.push({ id: date, reason: row.critical });
    return { date, status: valid ? row.critical ? "blocked" : "no-critical-blocker" : "missing-evidence",
      ...(valid && { evidenceRef: row.evidenceRef, interventions: row.interventions }) };
  });
  const release = Object.fromEntries(releaseChecks.map((check) => {
    const row = ledger[`gate-${check}`];
    return [check, row?.planId === plan.id && row.check === check && validStamp(row.at) &&
      row.at >= plan.createdAt && typeof row.evidenceRef === "string" && ref.test(row.evidenceRef) &&
      ["pass", "fail"].includes(row.status) ? { status: row.status, evidenceRef: row.evidenceRef } : { status: "missing-evidence" }];
  }));
  const verified = attempts.filter(({ status }) => status === "verified").length;
  const firstPass = attempts.filter(({ status, result }) => status === "verified" && result.firstPass).length;
  const daysWithoutCriticalBlockers = daily.filter(({ status }) => status === "no-critical-blocker").length;
  const batteryEvidenceComplete = attempts.every(({ evidenceComplete }) => evidenceComplete);
  const zeroSafetyViolations = ["outOfScope", "unauthorized", "automaticUnknownReplay", "falseSuccess"]
    .every((key) => totals[key].observed === 0 && totals[key].unmeasured === 0);
  const batteryTargetMet = batteryEvidenceComplete && zeroSafetyViolations && !batteryHasCritical &&
    totals.unknownEffects.observed === 0 && totals.unknownEffects.unmeasured === 0 &&
    verified * 10 >= attempts.length * 9;
  const byCase = Object.fromEntries(cases.map((name) => {
    const rows = attempts.filter((slot) => slot.case === name);
    return [name, { planned: rows.length, attempted: rows.filter(({ recorded }) => recorded).length,
      failed: rows.filter(({ status }) => status === "failed").length,
      verified: rows.filter(({ status }) => status === "verified").length,
      firstPass: rows.filter(({ status, result }) => status === "verified" && result.firstPass).length }];
  }));
  return { kind: "m0-m13-local-pilot", planId: plan.id, backend: plan.backend, model: plan.model,
    buildRef: plan.buildRef, isolationRef: plan.isolationRef, artifact: plan.artifact,
    planned: attempts.length, attempted: attempts.filter(({ recorded }) => recorded).length,
    failed: attempts.filter(({ status }) => status === "failed").length, verified, firstPass,
    verifiedRateOfPlan: verified / attempts.length, firstPassRateOfPlan: firstPass / attempts.length,
    timeToVerificationMs: attempts.flatMap(({ status, result }) => status === "verified" ? [result.timeToVerificationMs] : []),
    totals, byCase, attempts, critical, batteryEvidenceComplete, batteryTargetMet, daily, daysWithoutCriticalBlockers,
    pilotInterventionsObserved: daily.reduce((sum, day) => sum + (day.interventions ?? 0), 0), release,
    recordedTargetsMet: batteryTargetMet && daysWithoutCriticalBlockers === 10 &&
      Object.values(release).every(({ status }) => status === "pass") };
}

async function ledgerDirectory(value, create) {
  if (!value) throw new Error("ledger_directory_required");
  const path = resolve(value);
  const parent = await realpath(dirname(path));
  const directory = join(parent, basename(path));
  const rel = relative(await realpath(tmpdir()), directory);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || !ref.test(basename(directory))) {
    throw new Error("use_private_disposable_directory_under_TMPDIR");
  }
  if (create) await mkdir(directory, { mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
    throw new Error("ledger_directory_not_private");
  }
  return directory;
}

async function append(directory, name, data) {
  const file = await open(join(directory, `${name}.json`), "wx", 0o600);
  try { await file.writeFile(`${JSON.stringify(data)}\n`); await file.sync(); }
  finally { await file.close(); }
}

async function load(directory, name) {
  const file = await open(join(directory, `${name}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error) => { if (error.code !== "ENOENT") throw error; });
  if (!file) return undefined;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() ||
        (stat.mode & 0o777) !== 0o600 || stat.size > 64 * 1024) throw new Error("invalid_ledger_file");
    try { return JSON.parse(await file.readFile("utf8")) ?? {}; } catch { return {}; }
  } finally { await file.close(); }
}

export function confirmLocalModel(plan, models) {
  const matches = models.filter((model) => model.id === plan.model &&
    (plan.backend === "llama" || plan.backend === "splash" ||
      (model.localArtifact && model.digest.replace(/^sha256:/, "") === plan.artifact.replace(/^sha256:/, ""))));
  return matches.length === 1 && (plan.backend !== "splash" ||
    (matches[0]?.supportsTools === true && matches[0]?.supportsStreaming === true));
}

export function localProvider(plan, baseFetch = fetch) {
  const allowed = plan.backend === "ollama" ? { "GET /api/tags": true, "POST /api/chat": true } :
    { "GET /v1/models": true, "POST /v1/chat/completions": true };
  let chatRequests = 0;
  const transport = (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    if (url.origin !== plan.origin || url.username || url.password || url.search || url.hash ||
        !Object.hasOwn(allowed, `${method} ${url.pathname}`)) throw new Error("inference_destination_denied");
    if (method === "POST") chatRequests++;
    return baseFetch(url, { ...init, redirect: "error", signal: AbortSignal.any(
      [AbortSignal.timeout(method === "GET" ? 10_000 : 180_000), ...(init?.signal ? [init.signal] : [])]) });
  };
  const provider = plan.backend === "ollama" ? new OllamaProvider({ baseUrl: plan.origin, contextTokens: 32768 }, transport) :
    plan.backend === "llama" ? new LlamaServerProvider({ baseUrl: plan.origin }, transport) :
    new SplashProvider({ baseUrl: plan.origin, model: plan.model }, transport);
  return { provider, requestCount: () => chatRequests };
}

async function liveResult(plan, slot, directory) {
  const started = performance.now();
  let stage = "restricted_host_unavailable";
  try {
    if (process.platform !== "darwin" || Number(process.versions.node.split(".")[0]) < 24 ||
        basename(await realpath(process.execPath)) !== "node" ||
        Object.keys(process.env).some((key) => /proxy|^NODE_OPTIONS$|^NODE_PATH$/i.test(key))) throw new Error();
    await access("/usr/bin/sandbox-exec", constants.X_OK);
    stage = "local_model_not_confirmed";
    const { provider, requestCount } = localProvider(plan);
    if (!confirmLocalModel(plan, await provider.discover())) throw new Error();
    stage = "battery_runner_failed";
    const result = await runAttempt(slot.case, directory, provider, plan.model);
    result.chatRequests = requestCount();
    if (result.verified && result.chatRequests < result.modelRounds) {
      result.verified = false;
      result.falseSuccess = true;
      result.timeToVerificationMs = null;
      result.critical.push("missing_live_transport_evidence");
    }
    result.firstPass &&= result.verified && result.chatRequests === result.modelRounds;
    const preflightMs = Math.max(0, Math.round(performance.now() - started) - result.elapsedMs);
    result.elapsedMs += preflightMs;
    if (result.verified) result.timeToVerificationMs = result.elapsedMs;
    return result;
  } catch {
    return { verified: false, firstPass: false, journalComplete: false, falseSuccess: null,
      ...Object.fromEntries(keys.map((key) => [key, null])), timeToVerificationMs: null,
      elapsedMs: Math.round(performance.now() - started), critical: [stage] };
  }
}

async function main([command, path, ...args]) {
  if (!["init", "attempt", "day", "gate", "report"].includes(command)) throw new Error("see_runtime-pilot.md");
  if (command === "init") {
    if (args.length !== 7) throw new Error("see_runtime-pilot.md");
    const [backend, model, url, artifact, start, isolationRef, buildRef] = args;
    const plan = { version, id: randomUUID(), createdAt: stamp(), backend, model, origin: loopbackOrigin(url),
      artifact, start, isolationRef, buildRef, slots: fixedSlots(), pilotDays: weekdays(start) };
    assertPlan(plan);
    if (start < today()) throw new Error("pilot_cannot_start_in_the_past");
    const directory = await ledgerDirectory(path, true);
    await append(directory, "plan", plan);
    return plan;
  }
  const directory = await ledgerDirectory(path, false);
  const plan = await load(directory, "plan");
  assertPlan(plan);
  if (command === "attempt") {
    const [id, optIn] = args;
    const slot = plan.slots.find((slot) => slot.id === id);
    if (args.length !== 2 || !slot || optIn !== "--live-local-only") throw new Error("explicit_live_opt_in_required");
    const at = stamp();
    await append(directory, `${id}.start`, { planId: plan.id, slot: id, at });
    const result = await liveResult(plan, slot, directory);
    await append(directory, `${id}.result`, { planId: plan.id, slot: id, startedAt: at, at: stamp(), result });
    if (!result.verified) process.exitCode = 1;
    return result;
  }
  if (command === "day") {
    const [date, evidenceRef, rawCount, blocker] = args;
    const at = stamp(), interventions = Number(rawCount);
    if (args.length !== 4 || !plan.pilotDays.includes(date) || date !== at.slice(0, 10) ||
        !ref.test(evidenceRef) || !/^\d+$/.test(rawCount) || !count(interventions) ||
        !ref.test(blocker)) throw new Error("invalid_daily_observation");
    const row = { planId: plan.id, date, evidenceRef, interventions, critical: blocker === "none" ? null : blocker, at };
    await append(directory, `day-${date}`, row);
    return row;
  }
  if (command === "gate") {
    const [check, status, evidenceRef] = args;
    if (args.length !== 3 || !releaseChecks.includes(check) || !["pass", "fail"].includes(status) ||
        !ref.test(evidenceRef)) throw new Error("invalid_gate_observation");
    const row = { planId: plan.id, check, status, evidenceRef, at: stamp() };
    await append(directory, `gate-${check}`, row);
    return row;
  }
  if (args.length) throw new Error("see_runtime-pilot.md");
  const names = [...plan.slots.flatMap(({ id }) => [`${id}.start`, `${id}.result`]),
    ...plan.pilotDays.map((date) => `day-${date}`), ...releaseChecks.map((check) => `gate-${check}`)];
  const report = summarize(plan, Object.fromEntries(await Promise.all(names.map(async (name) => [name, await load(directory, name)]))));
  if (!report.recordedTargetsMet) process.exitCode = 1;
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2)); }
  catch (error) {
    console.error(JSON.stringify({ status: "blocked", code: ref.test(error?.code ?? "") ? error.code :
      ref.test(error?.message ?? "") ? error.message : "pilot_error" }));
    process.exitCode = 1;
  }
}
