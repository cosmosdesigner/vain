import { createHash, randomUUID } from "node:crypto";
import { isContextOverflow, ProviderHttpError, providerRetryDelay, waitForProviderRetry } from "./provider-retry.js";
import { scheduleInspections } from "./tool-scheduler.js";
import { ToolError } from "./tool-error.js";
export { ToolError } from "./tool-error.js";
import { scheduler } from "node:timers/promises";
import * as AjvNamespace from "ajv";
import type { ValidateFunction } from "ajv";
import type { InternalRequest, StreamEvent, StreamProvider } from "../providers/internal-types.js";
import type { CheckEvidence, Decision, PolicyDecisionRequest, RunEvent, SessionStore, ToolDefinition, TurnDiagnostics, WorkSummary } from "../sdk/index.js";
import { buildContext, checkModelBudget, contextCost, type ModelBudget } from "./session-context.js";
import { orderCalls } from "./call-order.js";
import { argumentHint, ToolProgress } from "./tool-recovery.js";
import { executionClock } from "./execution-budget.js";
import { turnDiagnostics } from "./turn-diagnostics.js";
import { summarizeWork, WorkEvidence, workPlan } from "./work-verification.js";

type Call = Extract<StreamEvent, { type: "tool-call" }>;
export type ToolResult = { ok: boolean; code?: string; [key: string]: unknown };
export type Approval = PolicyDecisionRequest & {
  callId?: string;
  target: Record<string, unknown>;
  /** Exact portable outbound request. This preview is not duplicated into the approval journal. */
  preview?: InternalRequest;
};
export interface RecoveryRequest {
  turnId: string;
  callId: string;
  target: Record<string, unknown>;
}
export interface PreparedTool {
  request: Omit<PolicyDecisionRequest, "sessionId" | "turnId">;
  target: Record<string, unknown>;
  plan?(): Record<string, unknown>;
  execute(signal: AbortSignal, output: (channel: "stdout" | "stderr", text: string) => void): Promise<ToolResult>;
  executeParallel?(signal: AbortSignal): Promise<ToolResult>;
}
export interface CodingTool {
  definition: ToolDefinition;
  /** Reserved for trusted built-in, non-streaming workspace inspections. */
  parallelInspection?: boolean;
  prepare(input: Record<string, unknown>): PreparedTool;
}
class JournalError extends Error {}
class Pause extends Error {
  constructor(readonly reason: string, readonly recovery?: RecoveryRequest) { super(reason); }
}
export interface TurnBudget {
  modelRounds: number;
  toolCalls: number;
  timeoutMs?: number;
  maxActiveMs?: number;
  providerIdleMs?: number;
  toolTimeoutMs?: number;
  commandTimeoutMs?: number;
  maxStagnantRounds?: number;
  parallelReads?: number;
  repeatFailures: number;
}
export interface TurnInput {
  sessionId: string;
  model: string;
  instruction: string;
  signal?: AbortSignal;
  budget?: Partial<TurnBudget>;
  onEvent?: (event: RunEvent) => void;
  takeSteering?: () => readonly string[];
  onSteeringApplied?: (count: number) => void;
  approve?: (request: Approval, signal: AbortSignal) => Decision | Promise<Decision>;
}
export type ResumeInput = Pick<TurnInput, "sessionId" | "signal" | "onEvent" | "approve" | "takeSteering" | "onSteeringApplied"> & {
  recoverCommand?: (request: RecoveryRequest, signal: AbortSignal) => "skip" | "retry" | Promise<"skip" | "retry">;
};
export interface TurnOutcome {
  usage?: { input: number; output: number; reportedRounds: number };
  turnId: string;
  status: "completed" | "blocked" | "failed" | "cancelled";
  reason: string;
  answer: string;
  rounds: number;
  calls: number;
  recovery?: RecoveryRequest;
  diagnostics?: TurnDiagnostics;
  work?: WorkSummary;
}
interface TurnServices {
  inspector?: import("../sdk/inspection.js").Inspector;
  chatOnly?: true;
  store: SessionStore;
  provider: StreamProvider;
  providerTarget: Record<string, unknown>;
  providerDecision: Decision;
  workspace: string;
  fingerprint?(path: string, sessionId: string, turnId: string): string | undefined;
  profile: string;
  tools(): readonly CodingTool[];
  decide(request: PolicyDecisionRequest): Decision;
  modelBudget: ModelBudget;
  route?: string;
  durable?: {
    history(): Promise<readonly RunEvent[]>;
    output(ref: string): Promise<string | null>;
    reconcilePatch(target: Record<string, unknown>, intent?: Record<string, unknown>): ToolResult;
    resume?: { turnId: string; events: readonly RunEvent[]; recoverCommand?: ResumeInput["recoverCommand"] };
    handoffFrom?: { provider: string; model: string };
    continuedFrom?: string;
    previousWork?: readonly RunEvent[];
  };
}

const defaults = { modelRounds: 16, toolCalls: 32, repeatFailures: 2, providerIdleMs: 300_000,
  toolTimeoutMs: 60_000, commandTimeoutMs: 120_000, maxStagnantRounds: 4, parallelReads: 4 };
const maxArguments = 64 * 1024;
const inspectionWindow = 12;
const inspectionRepeatLimit = 5;
const maxText = 64 * 1024;
const Ajv = AjvNamespace.default;
const ajv = new Ajv({ ownProperties: true });
const validators = new WeakMap<ToolDefinition, ValidateFunction>();

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, stable(v)]));
  }
  return value;
}

/** Allows cancellation even when a client callback or provider does not settle on abort. */
async function interruptible<T>(signal: AbortSignal, operation: () => T | PromiseLike<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([interrupted, Promise.resolve().then(operation)]); }
  finally { signal.removeEventListener("abort", abort); }
}

export async function runCodingTurn(input: TurnInput, services: TurnServices): Promise<TurnOutcome> {
  const budget = { ...defaults, ...input.budget };
  for (const [name, value] of Object.entries(budget)) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) throw new RangeError(`Invalid turn budget: ${name}`);
  }
  if (budget.timeoutMs !== undefined && budget.maxActiveMs !== undefined) throw new RangeError("Conflicting turn deadlines");
  if (budget.timeoutMs === undefined) budget.maxActiveMs ??= 1_800_000;
  else {
    // Older wall-clock configurations did not shorten individual operations.
    budget.providerIdleMs = input.budget?.providerIdleMs ?? budget.timeoutMs;
    budget.toolTimeoutMs = input.budget?.toolTimeoutMs ?? budget.timeoutMs;
    budget.commandTimeoutMs = input.budget?.commandTimeoutMs ?? budget.timeoutMs;
  }
  const previous = services.durable?.resume?.events.findLast(({ diagnostics }) => diagnostics !== undefined)?.diagnostics;
  const clock = executionClock(budget.timeoutMs ?? Math.max(0, budget.maxActiveMs! - (previous?.activeMs ?? 0)),
    budget.timeoutMs === undefined);
  const diagnostics = turnDiagnostics(previous, budget.modelRounds, budget.toolCalls);
  try {
    return await executeTurn(input, services, budget, clock, diagnostics);
  } finally { clock.stop(); }
}

async function executeTurn(input: TurnInput, services: TurnServices, budget: TurnBudget & typeof defaults,
  clock: ReturnType<typeof executionClock>, diagnostics: ReturnType<typeof turnDiagnostics>): Promise<TurnOutcome> {
  const deadline = clock.signal;
  const journalFailure = new AbortController();
  const signal = AbortSignal.any([deadline, journalFailure.signal, ...(input.signal ? [input.signal] : [])]);
  const requireActive = () => { clock.check(); signal.throwIfAborted(); };
  const { durable } = services;
  const turnId = durable?.resume?.turnId ?? randomUUID();
  const { sessionId } = input;
  const journal = [...(durable?.resume?.events ?? [])];
  const priorWork = durable?.previousWork ?? [];
  const originalStart = (priorWork.length ? priorWork : journal).find(({ type }) => type === "start")?.data;
  const plan = services.chatOnly ? undefined : originalStart && "instruction" in originalStart
    ? originalStart.plan ?? workPlan(originalStart.instruction) : workPlan(input.instruction);
  const evidence = new WorkEvidence(plan, (path) => services.fingerprint?.(path, sessionId, turnId));
  for (const event of [...priorWork, ...journal]) evidence.record(event);
  let rounds = journal.filter(({ type }) => type === "model-round").length;
  let calls = journal.filter(({ type }) => type === "tool-call").length;
  let answer = "";
  const counts = diagnostics.counters;
  let writing = Promise.resolve();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const make = (type: RunEvent["type"], data?: RunEvent["data"], callId?: string): RunEvent =>
    ({ id: randomUUID(), sessionId, turnId, type, data, callId });
  const append = (events: RunEvent[]) => {
    const queued = writing.then(async () => {
      journalFailure.signal.throwIfAborted();
      const last = events.at(-1);
      if (last && last.type !== "delta" && last.type !== "tool-output") {
        events[events.length - 1] = { ...last, diagnostics: last.diagnostics ?? diagnostics.snapshot() };
      }
      try { await services.store.appendEvents(sessionId, turnId, events); }
      catch (cause) {
        const error = new JournalError("Could not append turn event", { cause });
        journalFailure.abort(error);
        throw error;
      }
      journal.push(...events);
      for (const event of events) evidence.record(event);
      // Observers have no authority over the turn or journal.
      for (const event of events) try { input.onEvent?.(structuredClone(event)); } catch { /* observer failure */ }
    });
    writing = queued.catch(() => undefined);
    return queued;
  };
  const emit = (type: RunEvent["type"], data?: RunEvent["data"], callId?: string) => append([make(type, data, callId)]);
  const waitForHuman = async <T>(wait: () => Promise<T>) => {
    diagnostics.transition("approval");
    try { return await clock.approval(wait); }
    finally { diagnostics.transition("host"); }
  };
  const factualSummary = (reason: string) => {
    let successful = 0, failed = 0, changes = 0, exits = 0;
    for (const event of journal) {
      if (event.type !== "tool-result" || !event.data || !("result" in event.data)) continue;
      let result: ToolResult;
      try { result = JSON.parse(event.data.result) as ToolResult; } catch { continue; }
      if (result?.ok === true) successful++;
      else if (result?.ok === false) failed++;
      if (result?.ok === true && result.verified === true && result.changed === true) changes++;
      if (typeof result?.exitCode === "number") exits++;
    }
    return `Turn incomplete (${reason}). Recorded tool results: ${successful} successful, ${failed} failed. Verified file edits: ${changes} (published bytes only). Command exits recorded: ${exits}. See /summary for details.`;
  };
  const finish = async (status: TurnOutcome["status"], reason: string) => {
    clearInterval(heartbeat);
    const facts = evidence.facts();
    if ((status === "completed" || reason === "unresolved_tool_failures") && facts.checks.some(({ status }) => status !== "passed")) {
      status = "blocked";
      reason = "required_check_incomplete";
    }
    const work = summarizeWork(facts, status, reason);
    const events: RunEvent[] = [];
    if ((status === "failed" && !answer) || (status === "blocked" &&
        (reason.endsWith("_budget") || reason === "provider_idle_timeout" || reason === "stagnant_inspection"))) {
      const summary = factualSummary(reason);
      const delta = `${answer ? "\n\n" : ""}${summary}`;
      answer += delta;
      events.push(make("delta", { delta }));
    }
    const snapshot = diagnostics.snapshot();
    await append([...events, { ...make("complete", { status, reason, rounds, calls, work }), diagnostics: snapshot }]);
    return { turnId, status, reason, answer, rounds, calls, work, diagnostics: snapshot, ...(snapshot.usage && { usage: snapshot.usage }) };
  };
  const stopped = () => input.signal?.aborted
    ? finish("cancelled", "cancelled")
    : finish("blocked", budget.timeoutMs === undefined ? "active_time_budget" : "time_budget");
  const authorize = async (decision: Decision, scope: Omit<Approval, "sessionId" | "turnId" | "preview">,
    preview?: InternalRequest) => {
    if (decision === "deny") return false;
    const request = { sessionId, turnId, ...scope };
    const previous = journal.findLast(({ type, callId, data }) => type === "approval" && callId === request.callId &&
      data && "request" in data && JSON.stringify(stable(data.request)) === JSON.stringify(stable(request)))?.data;
    if (previous && "decision" in previous && request.callId && previous.decision !== "pending") {
      return previous.decision === "allow";
    }
    if (decision === "allow") return true;
    if (!previous || !("decision" in previous) || previous.decision !== "pending") {
      await emit("approval", { request, decision: "pending" }, request.callId);
    }
    let response: "allow" | "deny" = "deny";
    try {
      const approval = await waitForHuman(() =>
        interruptible(signal, () => input.approve?.(structuredClone({ ...request, preview }), signal)));
      if (durable && (approval === undefined || approval === "pending")) throw new Pause("approval_required");
      if (approval === "allow") response = "allow";
    } catch (error) {
      if (error instanceof Pause) throw error;
      await emit("approval", { request, decision: response }, request.callId);
      throw error;
    }
    await emit("approval", { request, decision: response }, request.callId);
    requireActive();
    return response === "allow";
  };
  checkModelBudget(services.modelBudget);
  if (!durable?.resume) await emit("start", { instruction: input.instruction, workspace: services.workspace, profile: services.profile,
    provider: services.provider.id, model: input.model, destination: String(services.providerTarget.destination), budget: { ...budget },
    handoffFrom: durable?.handoffFrom, continuedFrom: durable?.continuedFrom, route: services.route, ...(plan && { plan }) });
  const toolMap = (tools: readonly CodingTool[]) => new Map(tools.map((tool) => [tool.definition.name, tool]));
  const definitions = (tools: readonly CodingTool[]) =>
    tools.map(({ definition: { name, description, inputSchema } }) => ({ name, description, inputSchema }));
  const failures = new Map<string, number>();
  const inspections = new Set<string>();
  const recentInspections: boolean[] = [];
  let repeatedRootListing = false;
  let recoveringListing = false;
  let listingRecoveryProgress = false;
  let novelOperation = false;
  let stagnantRounds = counts.stagnantRounds;
  const progress = new ToolProgress(input.instruction);
  const seenCallIds = new Set(journal.flatMap(({ type, callId }) => type === "tool-call" && callId ? [callId] : []));
  const runKey = ({ command, args, cwd }: Record<string, unknown>) => JSON.stringify([command, args, cwd]);
  const isSkipped = (target: Record<string, unknown>) => journal.some(({ type, data }) =>
    type === "recovery" && data && "resolution" in data && data.resolution === "skip" && runKey(data.target) === runKey(target));
  const asCall = (event: RunEvent): Call => {
    const data = event.data;
    if (!data || !("argumentsRaw" in data) || !event.callId) throw new JournalError("Invalid recorded tool call");
    return { type: "tool-call", name: data.toolName, callId: event.callId, argumentsRaw: data.argumentsRaw, index: data.index };
  };
  const track = (call: Call, result: ToolResult, target: Record<string, unknown>, replay = false) => {
    const targetKey = Object.keys(target).length ? call.name === "run" ? runKey(target) : JSON.stringify(stable(target)) : "";
    const outstanding = progress.pendingCount;
    // An observed nonzero exit from a different command cannot satisfy an
    // explicit requirement, but it need not block an independently passing check.
    if (!(plan?.checks.length && call.name === "run" && !evidence.check(call.name, call.argumentsRaw) &&
          result.code === "nonzero_exit" && Number.isInteger(result.exitCode) && result.signal == null)) {
      progress.record(call, result, target, JSON.stringify([call.name, targetKey, targetKey ? "" : call.argumentsRaw]));
    }
    if (!replay) {
      if (!result.ok) counts.failures++;
      counts.recoveries += Math.max(0, outstanding - progress.pendingCount);
    }
    if (result.ok && (call.name === "read" || call.name === "search")) {
      const observed = call.name === "read" && typeof result.hash === "string"
        ? [result.path, result.startLine, result.endLine, result.hash]
        : [stable(JSON.parse(call.argumentsRaw)), stable(result)];
      const key = createHash("sha256").update(JSON.stringify([call.name, observed])).digest("hex");
      const repeated = inspections.has(key);
      if (!repeated) {
        novelOperation = true;
        if (call.name === "read" && recoveringListing) {
          listingRecoveryProgress = true;
          recentInspections.length = 0;
          repeatedRootListing = false;
        }
      }
      else if (!replay) counts.repeatedInspections++;
      if (repeated && call.name === "search") {
        const args = JSON.parse(call.argumentsRaw);
        if (args.query === undefined && (args.path ?? ".") === ".") repeatedRootListing = true;
      }
      recentInspections.push(repeated);
      if (recentInspections.length > inspectionWindow) recentInspections.shift();
      if (inspections.size < 512) inspections.add(key);
    } else {
      // Other operations are not safely comparable; do not infer stagnation.
      novelOperation = true;
      if ((result.verified === true && result.changed === true) || call.name === "run") {
        inspections.clear();
        recentInspections.length = 0;
        repeatedRootListing = false;
      }
    }
    if (result.ok) return false;
    let identity: unknown = call.argumentsRaw;
    try { identity = stable(JSON.parse(call.argumentsRaw)); } catch { /* malformed input */ }
    const fingerprint = JSON.stringify([call.name, identity, result.code]);
    const count = (failures.get(fingerprint) ?? 0) + 1;
    failures.set(fingerprint, count);
    return count >= budget.repeatFailures;
  };
  const resultData = (result: ToolResult, target: Record<string, unknown>) => ({ result: JSON.stringify(result), target });
  let activeTools = 0;
  const dispatch = async (call: Call, tools: ReadonlyMap<string, CodingTool>, lastInRound = false,
    ready?: () => void, publish?: Promise<void>) => {
    requireActive();
    const callId = call.callId!;
    let result: ToolResult;
    let executionStarted: number | undefined;
    let outputWrites = Promise.resolve();
    let target: Record<string, unknown> = {};
    let checkEvidence: CheckEvidence | undefined;
    const check = evidence.check(call.name, call.argumentsRaw);
    try {
      const tool = tools.get(call.name);
      if (!tool) throw new ToolError("unknown_tool", `Unknown tool: ${call.name}`);
      let args: unknown;
      try { args = JSON.parse(call.argumentsRaw); }
      catch { throw new ToolError("malformed_arguments", `Expected a JSON object. ${argumentHint(call.name)}`); }
      let validate = validators.get(tool.definition);
      if (!validate) {
        validate = ajv.compile(tool.definition.inputSchema);
        // The compiled function is cached for this definition; do not retain
        // retired add-on schemas in Ajv's strong schema cache.
        ajv.removeSchema(tool.definition.inputSchema);
        validators.set(tool.definition, validate);
      }
      if (!validate(args)) throw new ToolError("invalid_arguments", `${ajv.errorsText(validate.errors)}. ${argumentHint(call.name)}`);
      if (call.name === "read" || call.name === "search") {
        target = { path: (args as { path?: string }).path ?? "." };
      }
      const prepared = tool.prepare(args as Record<string, unknown>);
      target = prepared.target;
      const request = { sessionId, turnId, ...prepared.request };
      if ((call.name === "patch" || call.name === "write") && progress.uncertainWrite(target.path)) {
        result = { ok: false, code: "patch_outcome_unknown", message: "Prior write could not be verified. Stop and inspect the file." };
      } else if (call.name === "run" && isSkipped(target)) {
        result = { ...target, ok: false, code: "recovery_skip", exitCode: null, signal: null,
          message: "The user chose not to repeat this command with an unknown outcome." };
      } else if (evidence.uncertainTarget(call.name, target) && !journal.some(({ type, data }) =>
        type === "recovery" && data && "retryCallId" in data && data.retryCallId === callId)) {
        result = { ...target, ok: false, code: "outcome_unknown", message: "Inspect the prior effects before attempting this operation again." };
      } else if (!await authorize(services.decide(request), { ...request, callId, target })) {
        result = { ...target, ...(call.name === "run" ? { exitCode: null, signal: null } : {}),
          ok: false, code: "denied", message: "Host policy denied this operation" };
      } else {
        requireActive();
        const intent = prepared.plan?.();
        await emit("tool-intent", { toolName: call.name, target, intent }, callId);
        requireActive();
        const inputs = check && evidence.snapshot(check);
        executionStarted = performance.now();
        const run = call.name === "run";
        const timeout = executionClock(run ? budget.commandTimeoutMs : budget.toolTimeoutMs, false);
        if (++activeTools === 1) diagnostics.transition("tool");
        ready?.();
        try {
          const toolSignal = AbortSignal.any([signal, timeout.signal]);
          result = await (prepared.executeParallel ? prepared.executeParallel(toolSignal) :
            prepared.execute(toolSignal, (channel, text) => {
            outputWrites = outputWrites.then(() => emit("tool-output", { channel, text }, callId));
            void outputWrites.catch(() => undefined);
          }));
        } catch (error) {
          if (journalFailure.signal.aborted) throw journalFailure.signal.reason;
          if (!timeout.signal.aborted || signal.aborted) throw error;
          // A mutation that throws on abort cannot be treated as a verified result.
          if (["patch", "write"].includes(call.name)) {
            result = durable ? durable.reconcilePatch(target, intent)
              : { ...target, ok: false, code: "patch_outcome_unknown" };
          } else result = { ...target, ok: false, code: run ? "command_timeout" : "tool_timeout" };
        } finally { timeout.stop(); if (--activeTools === 0) diagnostics.transition("host"); }
        if (timeout.signal.aborted && !signal.aborted && result.code === "cancelled") {
          result = { ...result, code: run ? "command_timeout" : "tool_timeout" };
        }
        if (check && inputs) checkEvidence = { inputs, stable: evidence.matches(check, inputs) };
      }
    } catch (error) {
      if (error instanceof JournalError || error instanceof Pause) throw error;
      result = error instanceof ToolError
        ? { ...target, ok: false, code: error.code, message: error.message }
        : { ...target, ok: false, code: signal.aborted ? "cancelled" : "tool_error",
          message: signal.aborted ? "Tool interrupted" : "Tool operation failed" };
    }
    const elapsedMs = executionStarted === undefined ? undefined : Math.round(performance.now() - executionStarted);
    ready?.();
    if (publish) await publish;
    const outputError: unknown = await outputWrites.then(() => undefined, (error: unknown) => error);
    const repeated = track(call, result, target);
    if (lastInRound) counts.stagnantRounds = stagnantRounds = novelOperation ? 0 : stagnantRounds + 1;
    await emit("tool-result", { ...resultData(result, target), elapsedMs, ...(checkEvidence && { checkEvidence }) }, callId);
    if (outputError) throw outputError;
    return repeated;
  };

  const recordCall = (call: Call) => make("tool-call", { toolName: call.name, argumentsRaw: call.argumentsRaw, index: call.index }, call.callId);
  const restore = async (dispatchAllowed: boolean) => {
    const recorded = new Map(journal.flatMap((event) => event.type === "tool-call" && event.callId
      ? [[event.callId, asCall(event)] as const] : []));
    const results = new Set<string>();
    const intents = new Map<string, RunEvent["data"]>();
    const retries = new Map<string, string>();
    let repeated = false;
     let recordedListingRecovery = false;
     for (const { type, data, callId, diagnostics } of journal) {
       if (type === "model-round") {
         novelOperation = false;
         recoveringListing = !recordedListingRecovery && !!diagnostics?.rootListingRecoveryAttempted;
         recordedListingRecovery ||= recoveringListing;
       }
      if (!callId) continue;
      if (type === "tool-intent") intents.set(callId, data);
      if (type === "recovery" && data && "resolution" in data && data.resolution === "retry" && data.retryCallId) {
        retries.set(callId, data.retryCallId);
      }
      if (type === "tool-result" && data && "result" in data) {
        results.add(callId);
        const call = recorded.get(callId);
        if (call) {
          const full = call.name === "search" && data.outputRef ? await durable!.output(data.outputRef.id) : null;
          repeated = track(call, JSON.parse(full ?? data.result) as ToolResult, data.target ?? {}, true) || repeated;
        }
      }
    }
    // Reconcile any recorded execution before dispatching unstarted calls or contacting a provider.
    for (const [callId, data] of intents) {
      if (!callId || results.has(callId) || !data || !("toolName" in data) || !("target" in data)) continue;
      const call = recorded.get(callId);
      if (!call) throw new JournalError("Recorded tool intent has no call");
      const { target } = data;
      let result: ToolResult;
      if (call.name === "run") {
        const recovery = { turnId, callId, target };
        if (!journal.some((event) => event.type === "recovery" && event.callId === callId)) {
          await emit("recovery", { target, resolution: "outcome_unknown" }, callId);
        }
        const recoverySignal = budget.timeoutMs === undefined
          ? AbortSignal.any([journalFailure.signal, ...(input.signal ? [input.signal] : [])]) : signal;
        const response = await waitForHuman(() =>
          interruptible(recoverySignal, () => durable?.resume?.recoverCommand?.(structuredClone(recovery), recoverySignal)));
        if (response !== "skip" && response !== "retry") throw new Pause("command_outcome_unknown", recovery);
        if (response === "retry" && !dispatchAllowed) throw new Pause("recovery_retry_denied", recovery);
        clock.check();
        if (response === "retry" && (calls >= budget.toolCalls || signal.aborted)) throw new Pause("recovery_retry_budget", recovery);
        result = { ...target, ok: false, code: "outcome_unknown", exitCode: null, signal: null,
          message: response === "retry" ? "Previous outcome unknown; the user requested a separately approved retry."
            : "Previous outcome unknown; the user chose not to repeat this command." };
        const retry = response === "retry" ? { ...call, callId: randomUUID() } : undefined;
        repeated = track(call, result, target) || repeated;
        await append([make("recovery", { target, resolution: response, retryCallId: retry?.callId }, callId),
          make("tool-result", resultData(result, target), callId), ...(retry ? [recordCall(retry)] : [])]);
        if (retry) {
          calls++;
          seenCallIds.add(retry.callId);
          recorded.set(retry.callId, retry);
          retries.set(callId, retry.callId);
        }
      } else {
        result = call.name === "patch" || call.name === "write" ? durable!.reconcilePatch(target, data.intent)
          : { ...target, ok: false, code: "interrupted_tool", message: "Tool result not recorded before interruption." };
        repeated = track(call, result, target) || repeated;
        await emit("tool-result", resultData(result, target), callId);
      }
      results.add(callId);
    }
    if (!dispatchAllowed || repeated || signal.aborted) return repeated;
    const tools = toolMap(services.tools());
    const remaining = orderCalls(recorded, retries).filter((call) => !results.has(call.callId!));
    for (const [index, call] of remaining.entries()) {
      if (await dispatch(call, tools, index === remaining.length - 1)) return true;
      if (signal.aborted) break;
    }
    return false;
  };
  let checkpointPending = false;
  if (durable) heartbeat = setInterval(() => {
    if (checkpointPending || diagnostics.phase === "approval" || signal.aborted) return;
    checkpointPending = true;
    void emit("execution-checkpoint").catch(() => undefined).finally(() => { checkpointPending = false; });
  }, 1000).unref();
  try {
    input.signal?.throwIfAborted();
     if (durable?.resume) {
       if (await restore(services.providerDecision !== "deny")) return await finish("blocked", "repeated_tool_failure");
       if (recoveringListing && !listingRecoveryProgress) counts.pendingStop ??= "stagnant_inspection";
    }
    requireActive();

    if (services.providerDecision === "deny") return await finish("blocked", "provider_denied");

    let contextBudget = counts.rejectedContextTokens === undefined ? services.modelBudget :
      { ...services.modelBudget, contextTokens: Math.min(services.modelBudget.contextTokens, counts.rejectedContextTokens) };
    let unappliedSteering = 0;
    while (rounds < budget.modelRounds) {
      requireActive();
      const steering = input.takeSteering?.() ?? [];
      unappliedSteering += steering.length;
      if (steering.length) await append(steering.map((message) => make("steering", { message })));
      requireActive();
      const history = durable ? await durable.history() : journal;
      const available = services.tools();
      const preview = definitions(available);
       const mixedInspectionLoop = recentInspections.length === inspectionWindow &&
         recentInspections.filter(Boolean).length >= inspectionRepeatLimit;
       const stagnant = mixedInspectionLoop || stagnantRounds >= budget.maxStagnantRounds;
       const otherStop = counts.pendingStop ?? (calls >= budget.toolCalls ? "tool_call_budget" : rounds + 1 === budget.modelRounds ? "model_round_budget" :
           budget.maxActiveMs && rounds > 0 && clock.remainingMs <= Math.min(20_000, budget.maxActiveMs / 10)
             ? "active_time_budget" : undefined);
       const recoverListing = !otherStop && stagnant && repeatedRootListing && !counts.rootListingRecoveryAttempted &&
         preview.some(({ name }) => name === "read");
       const finalReason = otherStop ?? (stagnant && !recoverListing ? "stagnant_inspection" : undefined);
       const guidance = finalReason
         ? "\nExecution must stop. Summarize recorded findings, changes, verification and unfinished work. Do not call tools or claim unverified success."
         : recoverListing ? "\nRecovery from repeated workspace listings. Use paths from the existing search results and read a source file directly relevant to the user's task. Do not list the workspace again. Only read is available in this round."
         : stagnantRounds >= Math.min(2, budget.maxStagnantRounds - 1) && stagnantRounds > 0 ||
           counts.repeatedInspections >= 2 && counts.repeatedInspections * 3 >= calls
           ? `\nInspections repeated unchanged results (${counts.repeatedInspections}; ${budget.toolCalls - calls} tool calls left). Use the existing evidence instead of repeating reads or searches. Make progress on the requested task, use a genuinely different inspection if needed, or explain what is missing.`
           : "";
        const checks = plan?.checks.length ? evidence.facts().checks : [];
        const checkGuidance = checks.some(({ status }) => status !== "not_run")
          ? `\nDeclared checks (in request order): ${checks.map(({ status }) => status).join(", ")}. Reuse passing checks only for the recorded file state.` : "";
        const context = buildContext(input.model, finalReason ? [] : recoverListing ? preview.filter(({ name }) => name === "read") : preview,
          history, contextBudget, services.inspector, guidance + checkGuidance, services.chatOnly);
       if (!context) {
         await emit("error", { code: "context_budget",
           message: `Required instructions and recorded facts do not fit with the tool catalog and response reserve (${contextBudget.contextTokens - contextBudget.reserveTokens} input budget). Choose a model with a larger effective context and try again.` });
         return await finish("blocked", "context_budget");
       }
      if (context.checkpoint) {
        counts.compactions++;
        await emit("compaction", context.checkpoint);
      }
      const { request } = context;
      const contextHash = services.providerDecision === "pending"
        ? createHash("sha256").update(JSON.stringify(request)).digest("hex") : undefined;
      if (!await authorize(services.providerDecision, { reason: "Send this request to the configured model destination",
        target: { ...services.providerTarget, model: input.model, contextHash } }, request)) {
        return await finish("blocked", "provider_denied");
      }
      requireActive();
       if (recoverListing) counts.rootListingRecoveryAttempted = true;
       recoveringListing = recoverListing;
       if (recoverListing) listingRecoveryProgress = false;
       await emit("model-round", { round: ++rounds });
      requireActive();
      // Approval and journaling can yield to another client. Do not send a stale
      // schema or silently replace a request the user has already approved.
       if (JSON.stringify(preview) !== JSON.stringify(definitions(services.tools()))) {
         return await finish("blocked", "tool_catalog_changed");
       }
       const requestContext = { ...context.estimate, ...context.evidence,
         budget: contextBudget.contextTokens, reserve: contextBudget.reserveTokens };
      const tools = toolMap(available);
      answer = "";
      const pending: Call[] = [];
      let streamStop: string | undefined;
      let finalError: unknown;
      let contextRejected = false;
      const inferenceStarted = performance.now();
      diagnostics.transition("inference");
      for (let attempt = 0;; attempt++) {
      requireActive();
      let delay: number | undefined;
      let receivedResponse = false;
      const idle = new AbortController();
      const streamSignal = AbortSignal.any([signal, idle.signal]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let waitingForFrame = false;
      const refreshIdle = () => {
        if (!waitingForFrame || streamSignal.aborted) return;
        clearTimeout(timer);
        timer = setTimeout(() => idle.abort(new ToolError("provider_idle_timeout", "No provider stream activity")), budget.providerIdleMs);
      };
       let stream: AsyncIterator<StreamEvent> | undefined;
       let sliceStarted = performance.now();
       try {
        counts.context = requestContext;
        stream = services.provider.stream(structuredClone(request), streamSignal, undefined, refreshIdle)[Symbol.asyncIterator]();
        for (;;) {
          // A provider can yield an already-buffered batch without touching the event
          // loop. Leave room for keyboard input and resize even in that case.
          if (performance.now() - sliceStarted >= 8) {
            await scheduler.yield();
            sliceStarted = performance.now();
          }
          waitingForFrame = true;
          refreshIdle();
          const item = await interruptible(streamSignal, () => stream!.next()).finally(() => {
            waitingForFrame = false;
            clearTimeout(timer);
          });
          streamSignal.throwIfAborted();
          if (item.done) throw new ToolError("truncated", "Model stream ended without completion");
           const event = item.value;
           receivedResponse = true;
           if (unappliedSteering && event.type !== "error") {
             try { input.onSteeringApplied?.(unappliedSteering); } catch { /* observer failure */ }
             unappliedSteering = 0;
           }
          if (event.type === "complete") {
            const reported = event.usage;
            if (reported && [reported.input, reported.output].every(n => Number.isSafeInteger(n) && n >= 0)) {
              counts.usage ??= { input: 0, output: 0, reportedRounds: 0 };
              counts.usage.input += reported.input;
               counts.usage.output += reported.output;
               counts.usage.reportedRounds++;
               counts.context = { ...requestContext, usage: { input: reported.input, output: reported.output } };
            }
            break;
          }
          if (event.type === "error") throw new ToolError(event.code ?? "provider_error", event.message);
          if ((event.type === "delta" && event.content) || event.type === "tool-call") {
            counts.firstOutputMs ??= Math.round(performance.now() - inferenceStarted);
          }
          if (event.type === "delta") {
            if (answer.length + event.content.length > maxText) { streamStop = "model_output_budget"; break; }
            answer += event.content;
            await emit("delta", { delta: event.content });
          }
          if (event.type === "tool-call") {
            if (finalReason) continue;
            if (pending.length >= budget.toolCalls - calls) {
              counts.pendingStop = "tool_call_budget";
              break;
            }
            if (event.argumentsRaw.length > maxArguments) { streamStop = "tool_argument_budget"; break; }
            pending.push({ ...event });
          }
        }
      } catch (error) {
        if (signal.aborted || error instanceof JournalError) throw error;
        const timedOut = idle.signal.aborted;
        if (!timedOut && !answer && pending.length === 0 &&
          ((error instanceof ProviderHttpError && error.contextExceeded) ||
            (error instanceof ToolError && isContextOverflow(error.code)))) {
          contextRejected = true;
          break;
        }
        if (!receivedResponse && services.providerDecision === "allow") delay = providerRetryDelay(error, timedOut, attempt);
        if (delay !== undefined && delay >= clock.remainingMs) delay = undefined;
        if (delay !== undefined) idle.abort();
        else if (timedOut) streamStop = "provider_idle_timeout";
        else if (finalReason) finalError = error;
        else throw error;
      } finally {
        clearTimeout(timer);
        // Do not wait on a provider generator stalled behind an aborted read.
        if (streamStop || counts.pendingStop || finalError || signal.aborted) idle.abort();
        try { void stream?.return?.().catch(() => undefined); } catch { /* iterator cleanup is best effort */ }
      }
      if (delay === undefined) break;
      await waitForProviderRetry(delay, signal);
      if (JSON.stringify(preview) !== JSON.stringify(definitions(services.tools()))) {
        return await finish("blocked", "tool_catalog_changed");
      }
      }
      diagnostics.transition("host");
      requireActive();
      if (contextRejected) {
        if (counts.rejectedContextTokens !== undefined || finalReason) return await finish("blocked", "context_budget");
        contextBudget = { ...contextBudget, contextTokens: contextBudget.reserveTokens +
          Math.max(1, Math.floor(contextCost(request) * 0.8)) };
        counts.rejectedContextTokens = contextBudget.contextTokens;
        await emit("execution-checkpoint");
        continue; // Fresh request and disclosure check; no tool batch was committed.
      }
      if (streamStop) return await finish("blocked", streamStop);
      if (finalError) await emit("error", { code: "partial_summary_unavailable", message: "The model did not finish the final summary." });
      if (finalReason) return await finish("blocked", finalReason);
       if (counts.pendingStop) {
        await emit("execution-checkpoint");
        continue; // Never dispatch an over-budget batch, even in part.
       }
       if (recoverListing && (!pending.length || pending.some(({ name }) => name !== "read"))) {
         counts.pendingStop = "stagnant_inspection";
         await emit("execution-checkpoint");
         continue;
       }
      if (pending.length === 0) {
        if (!answer.trim()) {
          answer = "";
          return await finish("blocked", "empty_response");
        }
        return progress.blocked
          ? await finish("blocked", "unresolved_tool_failures")
          : await finish("completed", "final_answer");
      }
      // Reject replay/ambiguous identifiers before dispatching any call in the batch.
      for (const call of pending) {
        call.callId ??= randomUUID();
        if (!call.callId || seenCallIds.has(call.callId)) throw new ToolError("duplicate_call_id", "Duplicate or empty tool call ID");
        seenCallIds.add(call.callId);
      }
      await append(pending.map(recordCall));
      calls += pending.length;
       novelOperation = false;
      for (let index = 0; index < pending.length;) {
        let end = index + 1;
        if (tools.get(pending[index].name)?.parallelInspection) {
          while (end < pending.length && end - index < Math.min(4, budget.parallelReads) &&
            tools.get(pending[end].name)?.parallelInspection) end++;
        }
        const repeated = end === index + 1
          ? await dispatch(pending[index], tools, end === pending.length)
          : await scheduleInspections(pending.slice(index, end), (call, ready, publish) =>
            dispatch(call, tools, call === pending.at(-1), ready, publish));
        index = end;
        clock.check();
        if (signal.aborted) return await stopped();
         if (repeated) return await finish("blocked", "repeated_tool_failure");
       }
       if (recoverListing && !listingRecoveryProgress) {
         counts.pendingStop = "stagnant_inspection";
         await emit("execution-checkpoint");
       }
    }
    return await finish("blocked", "model_round_budget");
  } catch (error) {
    if (error instanceof Pause) {
      clearInterval(heartbeat);
      const work = summarizeWork(evidence.facts(), "blocked", error.reason, true);
      await emit("execution-checkpoint", { work, pauseReason: error.reason });
      return { turnId, status: "blocked", reason: error.reason, answer, rounds, calls, work,
        recovery: error.recovery, diagnostics: diagnostics.snapshot() };
    }
    // A durable turn with an unjournaled result must remain resumable.
    if (durable && (error instanceof JournalError || journal.some(({ type, callId }) => type === "tool-intent" &&
      !journal.some((event) => event.type === "tool-result" && event.callId === callId)))) throw error;
    if (journalFailure.signal.aborted) {
      if (durable) throw journalFailure.signal.reason;
      return { turnId, status: "failed", reason: "journal_error", answer, rounds, calls, diagnostics: diagnostics.snapshot() };
    }
    if (signal.aborted && !(error instanceof JournalError)) return await stopped();
    const code = error instanceof ToolError ? error.code : error instanceof JournalError ? "journal_error" : "turn_error";
    await emit("error", { code, message: error instanceof ToolError || error instanceof JournalError
      ? error.message.slice(0, 2048) : "Coding turn failed" });
    return await finish("failed", code);
  } finally {
    clearInterval(heartbeat);
    await writing;
  }
}
