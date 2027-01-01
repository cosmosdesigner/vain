import { createHash, randomUUID } from "node:crypto";
import { isContextOverflow, ProviderHttpError, providerRetryDelay, waitForProviderRetry } from "./provider-retry.js";
import { scheduleInspections } from "./tool-scheduler.js";
import { ToolError } from "./tool-error.js";
export { ToolError } from "./tool-error.js";
import { scheduler } from "node:timers/promises";
import * as AjvNamespace from "ajv";
import type { ValidateFunction } from "ajv";
import type { InternalRequest, StreamEvent, StreamProvider } from "../providers/internal-types.js";
import type { CheckEvidence, Decision, ExpectedCheck, PolicyDecisionRequest, RunEvent, RunValue, RunVerification, SessionStore, ToolDefinition, TurnDiagnostics, WorkPlan, WorkSummary } from "../sdk/index.js";
import { buildHeadlessContext, checkModelBudget, contextCost, type buildContext, type ModelBudget } from "./session-context.js";
import { orderCalls } from "./call-order.js";
import { argumentHint, ToolProgress } from "./tool-recovery.js";
import { executionClock } from "./execution-budget.js";
import { turnDiagnostics } from "./turn-diagnostics.js";
import { commandKey, parseToolResult } from "./tool-effects.js";
import { ProgressTracker, stable } from "./progress-tracker.js";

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
  effect?: "read" | "write" | "external";
  plan?(): Record<string, unknown>;
  execute(signal: AbortSignal, output: (channel: "stdout" | "stderr", text: string) => void): Promise<ToolResult>;
  executeParallel?(signal: AbortSignal): Promise<ToolResult>;
}
export interface ExecutionTool {
  definition: ToolDefinition;
  /** Reserved for trusted built-in, non-streaming workspace inspections. */
  parallelInspection?: boolean;
  prepare(input: Record<string, unknown>, callId?: string): PreparedTool;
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
  turnId?: string;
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
  store: Pick<SessionStore, "appendEvents">;
  provider: StreamProvider;
  providerTarget: Record<string, unknown>;
  providerDecision: Decision;
  prepareInference?: (signal: AbortSignal) => Promise<void>;
  workspace: string;
  profile: string;
  tools(): readonly ExecutionTool[];
  decide(request: PolicyDecisionRequest): Decision;
  modelBudget: ModelBudget;
  route?: string;
  durable?: {
    history?(): Promise<readonly RunEvent[]>;
    output?(ref: string): Promise<string | null>;
    reconcilePatch?(target: Record<string, unknown>, intent?: Record<string, unknown>): ToolResult;
    resume?: { turnId: string; events: readonly RunEvent[]; recoverCommand?: ResumeInput["recoverCommand"] };
    handoffFrom?: { provider: string; model: string };
    continuedFrom?: string;
    previousWork?: readonly RunEvent[];
  };
}

interface HeadlessExecution {
  resources: Readonly<Record<string, RunValue>>;
  verifyRequired: boolean;
  verify?(answer: string, events: readonly RunEvent[], signal: AbortSignal): Promise<RunVerification>;
  reserve?(kind: "model" | "tool" | "verification", signal: AbortSignal, callId?: string): Promise<boolean>;
  acknowledgeUnknownEffect?: string;
}

interface CodingWork {
  plan?: WorkPlan;
  record(event: RunEvent): void;
  check(name: string, raw: string): ExpectedCheck | undefined;
  snapshot(check: ExpectedCheck): CheckEvidence["inputs"];
  matches(check: ExpectedCheck, inputs: CheckEvidence["inputs"]): boolean;
  uncertainTarget(name: string, target: Record<string, unknown>): boolean;
  ignoreFailure(name: string, result: ToolResult, check?: ExpectedCheck): boolean;
  settle(status: TurnOutcome["status"], reason: string): { status: TurnOutcome["status"]; reason: string; work: WorkSummary };
  pause(reason: string): WorkSummary;
  summary(events: readonly RunEvent[], toolResults: string): string;
  context(model: string, tools: InternalRequest["tools"], history: readonly RunEvent[], budget: ModelBudget,
    guidance: string): ReturnType<typeof buildContext>;
}

type CodingWorkFactory = (identity: { sessionId: string; turnId: string }, instruction: string, prior: readonly RunEvent[],
  start?: RunEvent["data"]) => CodingWork;
type ExecutionMode = { headless: HeadlessExecution; coding?: never } | { coding: CodingWorkFactory; headless?: never };

export type ExecutionBudget = Pick<TurnBudget, "modelRounds" | "toolCalls" | "timeoutMs" | "maxActiveMs" |
  "providerIdleMs" | "toolTimeoutMs" | "repeatFailures">;
type HeadlessInput = Omit<TurnInput, "takeSteering" | "onSteeringApplied" | "budget"> & { budget?: Partial<ExecutionBudget> };
type HeadlessServices = Pick<TurnServices, "store" | "provider" | "tools" | "decide" | "modelBudget"> & HeadlessExecution & {
  resume?: { turnId: string; events: readonly RunEvent[] };
};

/** Host callback execution. No workspace, coding evidence or coding recovery service is injected. */
export function runExecutionTurn(input: HeadlessInput, services: HeadlessServices): Promise<TurnOutcome> {
  const { resume, resources, verifyRequired, verify, reserve, acknowledgeUnknownEffect, ...shared } = services;
  return runTurnLoop(input, {
    ...shared, providerDecision: "allow", providerTarget: { destination: "host-callback" },
    // Keep the v1 start-event envelope compatible with existing journals and SDK validators.
    workspace: "", profile: "runtime", durable: { resume },
  }, { headless: { resources, verifyRequired, verify, reserve, acknowledgeUnknownEffect } });
}

const defaults = { modelRounds: 48, toolCalls: 128, repeatFailures: 2, providerIdleMs: 300_000,
  toolTimeoutMs: 60_000, commandTimeoutMs: 120_000, maxStagnantRounds: 4, parallelReads: 4 };
const maxArguments = 64 * 1024;
const maxText = 64 * 1024;
const Ajv = AjvNamespace.default;
const ajv = new Ajv({ ownProperties: true });
const validators = new WeakMap<ToolDefinition, ValidateFunction>();

/** Allows cancellation even when a client callback or provider does not settle on abort. */
async function interruptible<T>(signal: AbortSignal, operation: () => T | PromiseLike<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([interrupted, Promise.resolve().then(() => {
    signal.throwIfAborted();
    return operation();
  })]); }
  finally { signal.removeEventListener("abort", abort); }
}

export async function runTurnLoop(input: TurnInput, services: TurnServices, mode: ExecutionMode): Promise<TurnOutcome> {
  const budget = { ...defaults, ...input.budget };
  for (const [name, value] of Object.entries(budget)) {
    const min = mode.headless && name === "toolCalls" ? 0 : 1;
    if (!Number.isSafeInteger(value) || value < min || value > 2_147_483_647) throw new RangeError(`Invalid turn budget: ${name}`);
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
    return await executeTurn(input, services, mode, budget, clock, diagnostics);
  } finally { clock.stop(); }
}

async function executeTurn(input: TurnInput, services: TurnServices, { headless, coding }: ExecutionMode, budget: TurnBudget & typeof defaults,
  clock: ReturnType<typeof executionClock>, diagnostics: ReturnType<typeof turnDiagnostics>): Promise<TurnOutcome> {
  const deadline = clock.signal;
  const journalFailure = new AbortController();
  const signal = AbortSignal.any([deadline, journalFailure.signal, ...(input.signal ? [input.signal] : [])]);
  const requireActive = () => { clock.check(); signal.throwIfAborted(); };
  const { durable } = services;
  const turnId = durable?.resume?.turnId ?? input.turnId ?? randomUUID();
  const { sessionId } = input;
  const journal = [...(durable?.resume?.events ?? [])];
  const priorWork = durable?.previousWork ?? [];
  const originalStart = (priorWork.length ? priorWork : journal).find(({ type }) => type === "start")?.data;
  const evidence = coding?.({ sessionId, turnId }, input.instruction, [...priorWork, ...journal], originalStart);
  const plan = evidence?.plan;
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
        const error = new JournalError(headless ? "Runtime journal failure: could not append turn event" : "Could not append turn event", { cause });
        journalFailure.abort(error);
        throw error;
      }
      journal.push(...events);
      if (evidence) for (const event of events) evidence.record(event);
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
    let successful = 0, failed = 0;
    const events = [...priorWork, ...journal];
    for (const { type, data, callId } of events) {
      if (!data || !callId) continue;
      if (type !== "tool-result" || !("result" in data)) continue;
      const result = parseToolResult(data.result);
      if (!result) continue;
      if (result.ok) successful++;
      else failed++;
    }
    const toolResults = `Turn incomplete (${reason}). Recorded tool results: ${successful} successful, ${failed} failed.`;
    return evidence?.summary(events, toolResults) ?? toolResults;
  };
  const finish = async (status: TurnOutcome["status"], reason: string) => {
    clearInterval(heartbeat);
    const settlement = evidence?.settle(status, reason);
    const work = settlement?.work;
    if (settlement) ({ status, reason } = settlement);
    const events: RunEvent[] = [];
    if ((status === "failed" && !answer) || (status === "blocked" &&
        (reason.endsWith("_budget") || reason === "provider_idle_timeout" || reason === "stagnant_inspection"))) {
      const summary = factualSummary(reason);
      const delta = `${answer ? "\n\n" : ""}${summary}`;
      answer += delta;
      events.push(make("delta", { delta }));
    }
    const snapshot = diagnostics.snapshot();
    await append([...events, { ...make("complete", { status, reason, rounds, calls, work, ...(headless && { answer }) }), diagnostics: snapshot }]);
    return { turnId, status, reason, answer, rounds, calls, work, diagnostics: snapshot, ...(snapshot.usage && { usage: snapshot.usage }) };
  };
  const pause = async (reason: string, recovery?: RecoveryRequest, status: "blocked" | "cancelled" = "blocked") => {
    clearInterval(heartbeat);
    const work = evidence?.pause(reason);
    await emit("execution-checkpoint", headless ? { runtimePause: { status, reason, answer, rounds, calls } } : { work: work!, pauseReason: reason });
    const snapshot = diagnostics.snapshot();
    return { turnId, status, reason, answer, rounds, calls, work, recovery, diagnostics: snapshot,
      ...(headless && snapshot.usage && { usage: snapshot.usage }) };
  };
  const stopped = () => input.signal?.aborted
    ? headless ? pause("cancelled", undefined, "cancelled") : finish("cancelled", "cancelled")
    : finish("blocked", budget.timeoutMs === undefined ? "active_time_budget" : "time_budget");
  const previousApproval = (request: Omit<Approval, "preview">) => journal.findLast(({ type, callId, data }) =>
    type === "approval" && callId === request.callId && data && "request" in data &&
    JSON.stringify(stable(data.request)) === JSON.stringify(stable(request)))?.data;
  const reserve = async (kind: "model" | "tool" | "verification", callId?: string) => {
    if (headless?.reserve && !await interruptible(signal, () => headless.reserve!(kind, signal, callId))) {
      throw new Pause("global_budget");
    }
    requireActive();
  };
  const authorize = async (decision: Decision, scope: Omit<Approval, "sessionId" | "turnId" | "preview">,
    preview?: InternalRequest) => {
    if (decision === "deny") return false;
    const request = { sessionId, turnId, ...scope };
    const previous = previousApproval(request);
    if (previous && "decision" in previous && request.callId && previous.decision !== "pending") {
      return previous.decision === "allow";
    }
    if (decision === "allow" && !(headless && previous && "decision" in previous && previous.decision === "pending")) return true;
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
      if (!headless || !input.signal?.aborted) await emit("approval", { request, decision: response }, request.callId);
      throw error;
    }
    await emit("approval", { request, decision: response }, request.callId);
    requireActive();
    return response === "allow";
  };
  checkModelBudget(services.modelBudget);
  if (!durable?.resume) await emit("start", { instruction: input.instruction, workspace: services.workspace, profile: services.profile,
    provider: services.provider.id, model: input.model, destination: String(services.providerTarget.destination), budget: { ...budget },
    handoffFrom: durable?.handoffFrom, continuedFrom: durable?.continuedFrom, route: services.route, ...(plan && { plan }),
    ...(headless && { runtime: { version: 1, resources: headless.resources, verifyRequired: headless.verifyRequired } }) });
  const toolMap = (tools: readonly ExecutionTool[]) => new Map(tools.map((tool) => [tool.definition.name, tool]));
  const definitions = (tools: readonly ExecutionTool[]) =>
    tools.map(({ definition: { name, description, inputSchema } }) => ({ name, description, inputSchema }));
  const tracker = new ProgressTracker(!!headless);
  let recoveringListing = false;
  const progress = new ToolProgress(originalStart && "instruction" in originalStart ? originalStart.instruction : input.instruction, !!headless);
  const seenCallIds = new Set(journal.flatMap(({ type, callId }) => type === "tool-call" && callId ? [callId] : []));
  const isSkipped = (target: Record<string, unknown>) => journal.some(({ type, data }) =>
    type === "recovery" && data && "resolution" in data && data.resolution === "skip" && commandKey(data.target) === commandKey(target));
  const asCall = (event: RunEvent): Call => {
    const data = event.data;
    if (!data || !("argumentsRaw" in data) || !event.callId) throw new JournalError("Invalid recorded tool call");
    return { type: "tool-call", name: data.toolName, callId: event.callId, argumentsRaw: data.argumentsRaw, index: data.index };
  };
  const track = (call: Call, result: ToolResult, target: Record<string, unknown>, checkEvidence?: CheckEvidence, replay = false) => {
    const targetKey = Object.keys(target).length ? !headless && call.name === "run" ? commandKey(target) : JSON.stringify(stable(target)) : "";
    const outstanding = progress.pendingCount;
    const check = evidence?.check(call.name, call.argumentsRaw);
    if (!evidence?.ignoreFailure(call.name, result, check)) {
      let input: unknown = call.argumentsRaw;
      if (headless) try { input = stable(JSON.parse(call.argumentsRaw)); } catch { /* malformed input */ }
      progress.record(call, result, target, headless ? JSON.stringify([call.name, input])
        : JSON.stringify([call.name, targetKey, targetKey ? "" : call.argumentsRaw]));
    }
    if (progress.pendingCount < outstanding) tracker.recovered();
    if (!replay) {
      if (!result.ok) counts.failures++;
      counts.recoveries += Math.max(0, outstanding - progress.pendingCount);
    }
    const verification = check && checkEvidence?.stable ? [check, checkEvidence.inputs] : undefined;
    const { repeatedInspection, failureCount } = tracker.record(call.name, call.argumentsRaw, result, target, verification);
    if (!replay && repeatedInspection) counts.repeatedInspections++;
    if (recoveringListing && tracker.freshRead) tracker.clearInspectionWindow();
    return failureCount >= budget.repeatFailures;
  };
  const resultData = (result: ToolResult, target: Record<string, unknown>) => ({ result: JSON.stringify(result), target });
  let activeTools = 0;
  const dispatch = async (call: Call, tools: ReadonlyMap<string, ExecutionTool>, lastInRound = false,
    ready?: () => void, publish?: Promise<void>) => {
    requireActive();
    const callId = call.callId!;
    let result: ToolResult;
    let executionStarted: number | undefined;
    let intentCommitted = false;
    let outputWrites = Promise.resolve();
    let target: Record<string, unknown> = {};
    let checkEvidence: CheckEvidence | undefined;
    const check = evidence?.check(call.name, call.argumentsRaw);
    try {
      const tool = tools.get(call.name);
      if (!tool) throw new ToolError("unknown_tool", `Unknown tool: ${call.name}`);
      let args: unknown;
      try { args = JSON.parse(call.argumentsRaw); }
      catch { throw new ToolError("malformed_arguments", `Expected a JSON object.${headless ? "" : ` ${argumentHint(call.name)}`}`); }
      let validate = validators.get(tool.definition);
      if (!validate) {
        validate = ajv.compile(tool.definition.inputSchema);
        // The compiled function is cached for this definition; do not retain
        // retired add-on schemas in Ajv's strong schema cache.
        ajv.removeSchema(tool.definition.inputSchema);
        validators.set(tool.definition, validate);
      }
      if (!validate(args) || (headless && (!args || typeof args !== "object" || Array.isArray(args)))) {
        throw new ToolError("invalid_arguments", `${ajv.errorsText(validate.errors)}. ${headless ? "Use the declared object schema." : argumentHint(call.name)}`);
      }
      if (!headless && (call.name === "read" || call.name === "search")) {
        target = { path: (args as { path?: string }).path ?? "." };
      }
      const prepared = tool.prepare(args as Record<string, unknown>, callId);
      target = prepared.target;
      const request = { sessionId, turnId, ...prepared.request };
      const approval = { ...request, callId, target };
      const effectful = headless && prepared.effect !== "read";
      if (effectful && journal.some(({ type, data }) => type === "recovery" && data && "resolution" in data && data.resolution === "skip")) {
        result = { ok: false, code: "outcome_unknown", message: "Writes and external effects are disabled after an unknown outcome in this turn." };
      } else if (!headless && (call.name === "patch" || call.name === "write") && progress.uncertainWrite(target.path)) {
        result = { ok: false, code: "patch_outcome_unknown", message: "Prior write could not be verified. Stop and inspect the file." };
      } else if (!headless && call.name === "run" && isSkipped(target)) {
        result = { ...target, ok: false, code: "recovery_skip", exitCode: null, signal: null,
          message: "The user chose not to repeat this command with an unknown outcome." };
      } else if (evidence?.uncertainTarget(call.name, target) && !journal.some(({ type, data }) =>
        type === "recovery" && data && "retryCallId" in data && data.retryCallId === callId)) {
        result = { ...target, ok: false, code: "outcome_unknown", message: "Inspect the prior effects before attempting this operation again." };
      } else if (!await authorize(services.decide(headless ? approval : request), approval)) {
        result = { ...(!headless && target), ...(!headless && call.name === "run" ? { exitCode: null, signal: null } : {}),
          ok: false, code: "denied", message: "Host policy denied this operation" };
      } else {
        if (headless) await reserve("tool", callId);
        requireActive();
        const intent = headless ? { effect: prepared.effect } : prepared.plan?.();
        await emit("tool-intent", { toolName: call.name, target, intent }, callId);
        intentCommitted = true;
        requireActive();
        const inputs = check && evidence?.snapshot(check);
        const run = !headless && call.name === "run";
        const timeout = executionClock(run ? budget.commandTimeoutMs : budget.toolTimeoutMs, false);
        if (++activeTools === 1) diagnostics.transition("tool");
        ready?.();
        try {
          const toolSignal = AbortSignal.any([signal, timeout.signal]);
          if (headless) {
            result = await interruptible(toolSignal, async () => {
              // Policy may have changed during approval, reservation or journal IO.
              const decision = services.decide(approval);
              const recorded = previousApproval(approval);
              if (decision === "deny" || (decision === "pending" && !(recorded && "decision" in recorded && recorded.decision === "allow"))) {
                return { ok: false, code: "denied", message: "Current host policy no longer permits this operation" };
              }
              executionStarted = performance.now();
              const observed = await prepared.execute(toolSignal, () => undefined);
              timeout.check();
              clock.check();
              toolSignal.throwIfAborted();
              if (observed.outcome === "unknown" || (effectful && !observed.ok && observed.outcome !== "known")) {
                throw new ToolError("outcome_unknown", "Tool did not confirm the outcome of an effect");
              }
              return observed;
            });
          } else {
            executionStarted = performance.now();
            result = await (prepared.executeParallel ? prepared.executeParallel(toolSignal) :
              prepared.execute(toolSignal, (channel, text) => {
                outputWrites = outputWrites.then(() => emit("tool-output", { channel, text }, callId));
                void outputWrites.catch(() => undefined);
              }));
          }
        } catch (error) {
          if (journalFailure.signal.aborted) throw journalFailure.signal.reason;
          if (effectful && executionStarted !== undefined) {
            if (input.signal?.aborted) throw new Pause("cancelled");
            throw new Pause("tool_outcome_unknown", { turnId, callId, target });
          }
          if (!timeout.signal.aborted || signal.aborted) throw error;
          // A mutation that throws on abort cannot be treated as a verified result.
          if (!headless && ["patch", "write"].includes(call.name)) {
            result = durable?.reconcilePatch ? durable.reconcilePatch(target, intent)
              : { ...target, ok: false, code: "patch_outcome_unknown" };
          } else result = { ...target, ok: false, code: run ? "command_timeout" : "tool_timeout" };
        } finally { timeout.stop(); if (--activeTools === 0) diagnostics.transition("host"); }
        if (timeout.signal.aborted && !signal.aborted && result.code === "cancelled") {
          result = { ...result, code: run ? "command_timeout" : "tool_timeout" };
        }
        if (evidence && check && inputs) checkEvidence = { inputs, stable: evidence.matches(check, inputs) };
      }
    } catch (error) {
      if (error instanceof JournalError || error instanceof Pause) throw error;
      if (headless && input.signal?.aborted && !intentCommitted) throw new Pause("cancelled");
      result = error instanceof ToolError
        ? { ...target, ok: false, code: error.code, message: error.message }
        : { ...target, ok: false, code: signal.aborted ? "cancelled" : "tool_error",
          message: signal.aborted ? "Tool interrupted" : "Tool operation failed" };
    }
    const elapsedMs = executionStarted === undefined ? undefined : Math.round(performance.now() - executionStarted);
    ready?.();
    if (publish) await publish;
    const outputError: unknown = await outputWrites.then(() => undefined, (error: unknown) => error);
    const repeated = track(call, result, target, checkEvidence);
    if (lastInRound) counts.stagnantRounds = tracker.endRound(counts.stagnantRounds);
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
          tracker.beginRound();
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
           const full = !headless && call.name === "search" && data.outputRef ? await durable?.output?.(data.outputRef.id) : null;
          const result = parseToolResult(full ?? data.result);
          if (result) repeated = track(call, result, data.target ?? {}, data.checkEvidence, true) || repeated;
        }
      }
    }
    // Reconcile any recorded execution before dispatching unstarted calls or contacting a provider.
    let remainingResults = [...recorded.keys()].filter(callId => !results.has(callId)).length;
    const settleReconciled = (addsRetry = false) => {
      if (!addsRetry && --remainingResults === 0) counts.stagnantRounds = tracker.endRound(counts.stagnantRounds);
    };
    for (const [callId, data] of intents) {
      if (!callId || results.has(callId) || !data || !("toolName" in data) || !("target" in data)) continue;
      const call = recorded.get(callId);
      if (!call) throw new JournalError("Recorded tool intent has no call");
      const { target } = data;
      let result: ToolResult;
      if (headless) {
        if (data.intent?.effect !== "read") {
          if (!journal.some((event) => event.type === "recovery" && event.callId === callId)) {
            await emit("recovery", { target, resolution: "outcome_unknown" }, callId);
          }
          if (headless.acknowledgeUnknownEffect !== callId) throw new Pause("tool_outcome_unknown", { turnId, callId, target });
          result = { ok: false, code: "outcome_unknown", message: "Previous effect is unconfirmed; the host acknowledged it without replay." };
          repeated = track(call, result, target) || repeated;
          settleReconciled();
          await append([make("recovery", { target, resolution: "skip" }, callId), make("tool-result", resultData(result, target), callId)]);
        } else {
          result = { ok: false, code: "interrupted_tool", message: "Read result was not recorded before interruption." };
          repeated = track(call, result, target) || repeated;
          settleReconciled();
          await emit("tool-result", resultData(result, target), callId);
        }
      } else if (call.name === "run") {
        const recovery = { turnId, callId, target };
        if (!journal.some((event) => event.type === "recovery" && event.callId === callId)) {
          await emit("recovery", { target, resolution: "outcome_unknown" }, callId);
        }
        const recoverySignal = budget.timeoutMs === undefined
          ? AbortSignal.any([journalFailure.signal, ...(input.signal ? [input.signal] : [])]) : signal;
        let response: "skip" | "retry" | undefined;
        try {
          response = await waitForHuman(() =>
            interruptible(recoverySignal, () => durable?.resume?.recoverCommand?.(structuredClone(recovery), recoverySignal)));
        } catch (error) {
          if (input.signal?.aborted && !journalFailure.signal.aborted) throw new Pause("command_outcome_unknown", recovery);
          throw error;
        }
        if (response !== "skip" && response !== "retry") throw new Pause("command_outcome_unknown", recovery);
        if (response === "retry" && !dispatchAllowed) throw new Pause("recovery_retry_denied", recovery);
        clock.check();
        if (response === "retry" && (calls >= budget.toolCalls || signal.aborted)) throw new Pause("recovery_retry_budget", recovery);
        result = { ...target, ok: false, code: "outcome_unknown", exitCode: null, signal: null,
          message: response === "retry" ? "Previous outcome unknown; the user requested a separately approved retry."
            : "Previous outcome unknown; the user chose not to repeat this command." };
         const retry = response === "retry" ? { ...call, callId: randomUUID() } : undefined;
         repeated = track(call, result, target) || repeated;
         settleReconciled(!!retry);
        await append([make("recovery", { target, resolution: response, retryCallId: retry?.callId }, callId),
          make("tool-result", resultData(result, target), callId), ...(retry ? [recordCall(retry)] : [])]);
        if (retry) {
          calls++;
          seenCallIds.add(retry.callId);
          recorded.set(retry.callId, retry);
          retries.set(callId, retry.callId);
        }
      } else {
         result = (call.name === "patch" || call.name === "write") && durable?.reconcilePatch ? durable.reconcilePatch(target, data.intent)
          : { ...target, ok: false, code: "interrupted_tool", message: "Tool result not recorded before interruption." };
         repeated = track(call, result, target) || repeated;
         settleReconciled();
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
  const settleCandidate = async () => {
    if (headless) {
      requireActive();
      if (journal.some(({ type, data }) => type === "recovery" && data && "resolution" in data && data.resolution === "skip")) {
        return finish("blocked", "unconfirmed_tool_effects");
      }
      if (headless.verify || headless.verifyRequired) {
        const saved = journal.findLast(({ data }) => data && "runtimeVerification" in data)?.data;
        if (saved && "runtimeVerification" in saved) {
          if (!saved.runtimeVerification.ok) return finish("failed", "verification_failed");
        } else {
          if (!headless.verify) throw new Pause("verifier_required");
          await reserve("verification");
          const verification = await interruptible(signal, () => headless.verify!(answer, journal, signal));
          requireActive();
          await emit("execution-checkpoint", { runtimeVerification: verification });
          requireActive();
          if (!verification.ok) return finish("failed", "verification_failed");
        }
      }
    }
    return progress.blocked ? finish("blocked", "unresolved_tool_failures") : finish("completed", "final_answer");
  };
  let checkpointPending = false;
  if (durable) heartbeat = setInterval(() => {
    if (checkpointPending || diagnostics.phase === "approval" || signal.aborted) return;
    checkpointPending = true;
    void emit("execution-checkpoint").catch(() => undefined).finally(() => { checkpointPending = false; });
  }, 1000).unref();
  try {
    if (headless && durable?.resume) await emit("execution-checkpoint", { runtimeResumed: true });
    input.signal?.throwIfAborted();
     if (durable?.resume) {
       if (await restore(services.providerDecision !== "deny")) return await finish("blocked", "repeated_tool_failure");
       if (recoveringListing && !tracker.freshRead) counts.pendingStop ??= "stagnant_inspection";
     }
     requireActive();
    const candidate = headless && journal.findLast(({ data }) => data && "runtimeCandidate" in data)?.data;
    if (candidate && "runtimeCandidate" in candidate) {
      answer = candidate.runtimeCandidate;
      return await settleCandidate();
    }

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
       const history = durable?.history ? await durable.history() : journal;
      const available = services.tools();
      const preview = definitions(available);
        const stagnantRounds = counts.stagnantRounds;
        const stagnant = tracker.mixedInspectionLoop || stagnantRounds >= budget.maxStagnantRounds;
        const otherStop = counts.pendingStop ?? (!headless && calls >= budget.toolCalls ? "tool_call_budget" : !headless && rounds + 1 === budget.modelRounds ? "model_round_budget" :
           budget.maxActiveMs && rounds > 0 && clock.remainingMs <= Math.min(20_000, budget.maxActiveMs / 10)
             ? "active_time_budget" : undefined);
        const recoverListing = !otherStop && stagnant && tracker.repeatedRootListing && !counts.rootListingRecoveryAttempted &&
         preview.some(({ name }) => name === "read");
       const finalReason = otherStop ?? (stagnant && !recoverListing ? "stagnant_inspection" : undefined);
         const guidance = finalReason
           ? headless
             ? "\nExecution must stop. Summarize observed results and unfinished work. Do not call tools or claim unverified success."
             : "\nExecution must stop. Summarize recorded findings, changes, verification and unfinished work. Do not call tools or claim unverified success."
         : recoverListing ? "\nRecovery from repeated workspace listings. Use paths from the existing search results and read a source file directly relevant to the user's task. Do not list the workspace again. Only read is available in this round."
          : stagnantRounds >= 3
            ? "\nThe current strategy still produces no new evidence. Choose a different strategy now, or explain what is missing."
            : counts.repeatedInspections >= 2 && (stagnantRounds >= 2 || counts.repeatedInspections * 3 >= calls)
              ? `\nInspections repeated unchanged results (${counts.repeatedInspections}; ${budget.toolCalls - calls} tool calls left). Reuse existing evidence rather than repeating reads or searches.`
              : stagnantRounds >= 2
                ? "\nRecent tool rounds produced no new evidence. Reuse earlier results or try a different operation."
                : "";
         const offered = finalReason || (headless && calls >= budget.toolCalls) ? [] : recoverListing ? preview.filter(({ name }) => name === "read") : preview;
         const context = headless ? buildHeadlessContext(input.model, offered, history, contextBudget, input.instruction, guidance)
           : evidence?.context(input.model, offered, history, contextBudget, guidance);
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
      if (services.prepareInference) {
        await interruptible(signal, () => services.prepareInference!(signal));
        requireActive();
      }
      const contextHash = services.providerDecision === "pending"
        ? createHash("sha256").update(JSON.stringify(request)).digest("hex") : undefined;
       if (!await authorize(services.providerDecision, { reason: "Send this request to the configured model destination",
        target: { ...services.providerTarget, model: input.model, contextHash } }, request)) {
        return await finish("blocked", "provider_denied");
      }
       if (headless) await reserve("model");
       requireActive();
        if (recoverListing) counts.rootListingRecoveryAttempted = true;
       recoveringListing = recoverListing;
        tracker.beginRound();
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
            if (event.content) await emit("delta", { delta: event.content });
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
         if (!headless && !receivedResponse && services.providerDecision === "allow") delay = providerRetryDelay(error, timedOut, attempt);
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
         if (headless) return await finish("blocked", counts.pendingStop);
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
         if (headless) await emit("execution-checkpoint", { runtimeCandidate: answer });
         return await settleCandidate();
      }
      // Reject replay/ambiguous identifiers before dispatching any call in the batch.
      for (const call of pending) {
        call.callId ??= randomUUID();
        if (!call.callId || seenCallIds.has(call.callId)) throw new ToolError("duplicate_call_id", "Duplicate or empty tool call ID");
        seenCallIds.add(call.callId);
      }
       await append(pending.map(recordCall));
       calls += pending.length;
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
        if (recoverListing && !tracker.freshRead) {
         counts.pendingStop = "stagnant_inspection";
         await emit("execution-checkpoint");
       }
    }
    return await finish("blocked", "model_round_budget");
  } catch (error) {
    if (error instanceof Pause) {
      if (headless && input.signal?.aborted) return await pause("cancelled", error.recovery, "cancelled");
      return await pause(error.reason, error.recovery);
    }
    // A durable turn with an unjournaled result must remain resumable.
    if (durable && (error instanceof JournalError || (!headless && journal.some(({ type, callId }) => type === "tool-intent" &&
      !journal.some((event) => event.type === "tool-result" && event.callId === callId))))) throw error;
    if (journalFailure.signal.aborted) {
      if (durable) throw journalFailure.signal.reason;
      return { turnId, status: "failed", reason: "journal_error", answer, rounds, calls, diagnostics: diagnostics.snapshot() };
    }
    if (signal.aborted && !(error instanceof JournalError)) return await stopped();
    const code = error instanceof ToolError ? error.code : error instanceof JournalError ? "journal_error" : "turn_error";
    await emit("error", { code, message: error instanceof ToolError || error instanceof JournalError
      ? error.message.slice(0, 2048) : headless ? "Runtime turn failed" : "Coding turn failed" });
    return await finish("failed", code);
  } finally {
    clearInterval(heartbeat);
    await writing;
  }
}
