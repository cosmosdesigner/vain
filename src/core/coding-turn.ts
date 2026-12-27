import { createHash, randomUUID } from "node:crypto";
import { scheduler } from "node:timers/promises";
import * as AjvNamespace from "ajv";
import type { ValidateFunction } from "ajv";
import type { InternalRequest, StreamEvent, StreamProvider } from "../providers/internal-types.js";
import type { Decision, PolicyDecisionRequest, RunEvent, SessionStore, ToolDefinition } from "../sdk/index.js";
import { buildContext, checkModelBudget, type ModelBudget } from "./session-context.js";
import { orderCalls } from "./call-order.js";
import { argumentHint, ToolProgress } from "./tool-recovery.js";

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
}
export interface CodingTool {
  definition: ToolDefinition;
  prepare(input: Record<string, unknown>): PreparedTool;
}
export class ToolError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
class JournalError extends Error {}
class Pause extends Error {
  constructor(readonly reason: string, readonly recovery?: RecoveryRequest) { super(reason); }
}
export interface TurnBudget {
  modelRounds: number;
  toolCalls: number;
  timeoutMs: number;
  repeatFailures: number;
}
export interface TurnInput {
  sessionId: string;
  model: string;
  instruction: string;
  signal?: AbortSignal;
  budget?: Partial<TurnBudget>;
  onEvent?: (event: RunEvent) => void;
  approve?: (request: Approval, signal: AbortSignal) => Decision | Promise<Decision>;
}
export type ResumeInput = Pick<TurnInput, "sessionId" | "signal" | "onEvent" | "approve"> & {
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
}
interface TurnServices {
  inspector?: import("../sdk/inspection.js").Inspector;
  store: SessionStore;
  provider: StreamProvider;
  providerTarget: Record<string, unknown>;
  providerDecision: Decision;
  workspace: string;
  profile: string;
  tools(): readonly CodingTool[];
  decide(request: PolicyDecisionRequest): Decision;
  modelBudget: ModelBudget;
  route?: string;
  durable?: {
    history(): Promise<readonly RunEvent[]>;
    reconcilePatch(target: Record<string, unknown>, intent?: Record<string, unknown>): ToolResult;
    resume?: { turnId: string; events: readonly RunEvent[]; recoverCommand?: ResumeInput["recoverCommand"] };
    handoffFrom?: { provider: string; model: string };
  };
}

const defaults: TurnBudget = { modelRounds: 16, toolCalls: 32, timeoutMs: 180_000, repeatFailures: 2 };
const maxArguments = 64 * 1024;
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
  const deadline = AbortSignal.timeout(budget.timeoutMs);
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
  const { durable } = services;
  const turnId = durable?.resume?.turnId ?? randomUUID();
  const { sessionId } = input;
  const journal = [...(durable?.resume?.events ?? [])];
  let rounds = journal.filter(({ type }) => type === "model-round").length;
  let calls = journal.filter(({ type }) => type === "tool-call").length;
  let answer = "";
  let usage: TurnOutcome["usage"];
  const make = (type: RunEvent["type"], data?: RunEvent["data"], callId?: string): RunEvent =>
    ({ id: randomUUID(), sessionId, turnId, type, data, callId });
  const append = async (events: RunEvent[]) => {
    try { await services.store.appendEvents(sessionId, turnId, events); }
    catch (cause) { throw new JournalError("Could not append turn event", { cause }); }
    journal.push(...events);
    // Observers have no authority over the turn or journal.
    for (const event of events) try { input.onEvent?.(structuredClone(event)); } catch { /* observer failure */ }
  };
  const emit = (type: RunEvent["type"], data?: RunEvent["data"], callId?: string) => append([make(type, data, callId)]);
  const finish = async (status: TurnOutcome["status"], reason: string) => {
    await emit("complete", { status, reason, rounds, calls });
    return { turnId, status, reason, answer, rounds, calls, ...(usage && { usage }) };
  };
  const stopped = () => input.signal?.aborted
    ? finish("cancelled", "cancelled")
    : finish("blocked", "time_budget");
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
      const approval = await interruptible(signal, () => input.approve?.(structuredClone({ ...request, preview }), signal));
      if (durable && (approval === undefined || approval === "pending")) throw new Pause("approval_required");
      if (approval === "allow") response = "allow";
    } catch (error) {
      if (error instanceof Pause) throw error;
      await emit("approval", { request, decision: response }, request.callId);
      throw error;
    }
    await emit("approval", { request, decision: response }, request.callId);
    signal.throwIfAborted();
    return response === "allow";
  };
  checkModelBudget(services.modelBudget);
  if (!durable?.resume) await emit("start", { instruction: input.instruction, workspace: services.workspace, profile: services.profile,
    provider: services.provider.id, model: input.model, destination: String(services.providerTarget.destination), budget: { ...budget },
    handoffFrom: durable?.handoffFrom, route: services.route });
  const toolMap = (tools: readonly CodingTool[]) => new Map(tools.map((tool) => [tool.definition.name, tool]));
  const definitions = (tools: readonly CodingTool[]) =>
    tools.map(({ definition: { name, description, inputSchema } }) => ({ name, description, inputSchema }));
  const failures = new Map<string, number>();
  const progress = new ToolProgress();
  const seenCallIds = new Set(journal.flatMap(({ type, callId }) => type === "tool-call" && callId ? [callId] : []));
  const runKey = ({ command, args, cwd }: Record<string, unknown>) => JSON.stringify([command, args, cwd]);
  const isSkipped = (target: Record<string, unknown>) => journal.some(({ type, data }) =>
    type === "recovery" && data && "resolution" in data && data.resolution === "skip" && runKey(data.target) === runKey(target));
  const asCall = (event: RunEvent): Call => {
    const data = event.data;
    if (!data || !("argumentsRaw" in data) || !event.callId) throw new JournalError("Invalid recorded tool call");
    return { type: "tool-call", name: data.toolName, callId: event.callId, argumentsRaw: data.argumentsRaw, index: data.index };
  };
  const track = (call: Call, result: ToolResult, target: Record<string, unknown>) => {
    const targetKey = Object.keys(target).length ? call.name === "run" ? runKey(target) : JSON.stringify(stable(target)) : "";
    progress.record(call, result, target, JSON.stringify([call.name, targetKey, targetKey ? "" : call.argumentsRaw]));
    if (result.ok) return false;
    let identity: unknown = call.argumentsRaw;
    try { identity = stable(JSON.parse(call.argumentsRaw)); } catch { /* malformed input */ }
    const fingerprint = JSON.stringify([call.name, identity, result.code]);
    const count = (failures.get(fingerprint) ?? 0) + 1;
    failures.set(fingerprint, count);
    return count >= budget.repeatFailures;
  };
  const resultData = (result: ToolResult, target: Record<string, unknown>) => ({ result: JSON.stringify(result), target });
  const dispatch = async (call: Call, tools: ReadonlyMap<string, CodingTool>) => {
    signal.throwIfAborted();
    const callId = call.callId!;
    let result: ToolResult;
    let executionStarted: number | undefined;
    let outputWrites = Promise.resolve();
    let target: Record<string, unknown> = {};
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
      const prepared = tool.prepare(args as Record<string, unknown>);
      target = prepared.target;
      const request = { sessionId, turnId, ...prepared.request };
      if ((call.name === "patch" || call.name === "write") && progress.uncertainWrite(target.path)) {
        result = { ok: false, code: "patch_outcome_unknown", message: "Prior write could not be verified. Stop and inspect the file." };
      } else if (call.name === "run" && isSkipped(target)) {
        result = { ...target, ok: false, code: "recovery_skip", exitCode: null, signal: null,
          message: "The user chose not to repeat this command with an unknown outcome." };
      } else if (!await authorize(services.decide(request), { ...request, callId, target })) {
        result = { ...target, ...(call.name === "run" ? { exitCode: null, signal: null } : {}),
          ok: false, code: "denied", message: "Host policy denied this operation" };
      } else {
        signal.throwIfAborted();
        const intent = prepared.plan?.();
        await emit("tool-intent", { toolName: call.name, target, intent }, callId);
        signal.throwIfAborted();
        executionStarted = performance.now();
        result = await prepared.execute(signal, (channel, text) => {
          outputWrites = outputWrites.then(() => emit("tool-output", { channel, text }, callId));
          void outputWrites.catch(() => undefined);
        });
      }
    } catch (error) {
      if (error instanceof JournalError || error instanceof Pause) throw error;
      result = error instanceof ToolError
        ? { ...target, ok: false, code: error.code, message: error.message }
        : { ...target, ok: false, code: signal.aborted ? "cancelled" : "tool_error",
          message: signal.aborted ? "Tool interrupted" : "Tool operation failed" };
    }
    const elapsedMs = executionStarted === undefined ? undefined : Math.round(performance.now() - executionStarted);
    const outputError: unknown = await outputWrites.then(() => undefined, (error: unknown) => error);
    await emit("tool-result", { ...resultData(result, target), elapsedMs }, callId);
    if (outputError) throw outputError;
    return track(call, result, target);
  };

  const recordCall = (call: Call) => make("tool-call", { toolName: call.name, argumentsRaw: call.argumentsRaw, index: call.index }, call.callId);
  const restore = async (dispatchAllowed: boolean) => {
    const recorded = new Map(journal.flatMap((event) => event.type === "tool-call" && event.callId
      ? [[event.callId, asCall(event)] as const] : []));
    const results = new Set<string>();
    const intents = new Map<string, RunEvent["data"]>();
    const retries = new Map<string, string>();
    let repeated = false;
    for (const { type, data, callId } of journal) {
      if (!callId) continue;
      if (type === "tool-intent") intents.set(callId, data);
      if (type === "recovery" && data && "resolution" in data && data.resolution === "retry" && data.retryCallId) {
        retries.set(callId, data.retryCallId);
      }
      if (type === "tool-result" && data && "result" in data) {
        results.add(callId);
        const call = recorded.get(callId);
        if (call) repeated = track(call, JSON.parse(data.result) as ToolResult, data.target ?? {}) || repeated;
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
        const response = await interruptible(signal, () => durable?.resume?.recoverCommand?.(structuredClone(recovery), signal));
        if (response !== "skip" && response !== "retry") throw new Pause("command_outcome_unknown", recovery);
        if (response === "retry" && !dispatchAllowed) throw new Pause("recovery_retry_denied", recovery);
        if (response === "retry" && calls >= budget.toolCalls) throw new Pause("recovery_retry_budget", recovery);
        result = { ...target, ok: false, code: "outcome_unknown", exitCode: null, signal: null,
          message: response === "retry" ? "Previous outcome unknown; the user requested a separately approved retry."
            : "Previous outcome unknown; the user chose not to repeat this command." };
        const retry = response === "retry" ? { ...call, callId: randomUUID() } : undefined;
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
        await emit("tool-result", resultData(result, target), callId);
      }
      results.add(callId);
      repeated = track(call, result, target) || repeated;
    }
    if (!dispatchAllowed || repeated) return repeated;
    const tools = toolMap(services.tools());
    for (const call of orderCalls(recorded, retries)) {
      if (!results.has(call.callId!) && await dispatch(call, tools)) return true;
      if (signal.aborted) break;
    }
    return false;
  };
  try {
    signal.throwIfAborted();
    if (durable?.resume) {
      if (await restore(services.providerDecision !== "deny")) return await finish("blocked", "repeated_tool_failure");
    }

    if (services.providerDecision === "deny") return await finish("blocked", "provider_denied");

    while (rounds < budget.modelRounds) {
      signal.throwIfAborted();
      const history = durable ? await durable.history() : journal;
      const available = services.tools();
      const preview = definitions(available);
      const context = buildContext(input.model, preview, history, services.modelBudget, services.inspector);
      if (!context) return await finish("blocked", "context_budget");
      if (context.checkpoint) await emit("compaction", context.checkpoint);
      const { request } = context;
      const contextHash = services.providerDecision === "pending"
        ? createHash("sha256").update(JSON.stringify(request)).digest("hex") : undefined;
      if (!await authorize(services.providerDecision, { reason: "Send this request to the configured model destination",
        target: { ...services.providerTarget, model: input.model, contextHash } }, request)) {
        return await finish("blocked", "provider_denied");
      }
      signal.throwIfAborted();
      await emit("model-round", { round: ++rounds });
      signal.throwIfAborted();
      // Approval and journaling can yield to another client. Do not send a stale
      // schema or silently replace a request the user has already approved.
      if (JSON.stringify(preview) !== JSON.stringify(definitions(services.tools()))) {
        return await finish("blocked", "tool_catalog_changed");
      }
      const tools = toolMap(available);
      answer = "";
      const stream = services.provider.stream(structuredClone(request), signal)[Symbol.asyncIterator]();
      const pending: Call[] = [];
      let sliceStarted = performance.now();
      try {
        for (;;) {
          // A provider can yield an already-buffered batch without touching the event
          // loop. Leave room for keyboard input and resize even in that case.
          if (performance.now() - sliceStarted >= 8) {
            await scheduler.yield();
            sliceStarted = performance.now();
          }
          const item = await interruptible(signal, () => stream.next());
          if (item.done) throw new ToolError("truncated", "Model stream ended without completion");
          const event = item.value;
          if (event.type === "complete") {
            const counts = event.usage;
            if (counts && [counts.input, counts.output].every(n => Number.isSafeInteger(n) && n >= 0)) {
              usage ??= { input: 0, output: 0, reportedRounds: 0 };
              usage.input += counts.input;
              usage.output += counts.output;
              usage.reportedRounds++;
            }
            break;
          }
          if (event.type === "error") throw new ToolError(event.code ?? "provider_error", event.message);
          if (event.type === "delta") {
            if (answer.length + event.content.length > maxText) return await finish("blocked", "model_output_budget");
            answer += event.content;
            await emit("delta", { delta: event.content });
          }
          if (event.type === "tool-call") {
            if (pending.length >= budget.toolCalls - calls) return await finish("blocked", "tool_call_budget");
            if (event.argumentsRaw.length > maxArguments) return await finish("blocked", "tool_argument_budget");
            pending.push({ ...event });
          }
        }
      } finally {
        // Do not wait on a provider generator stalled behind an aborted read.
        void stream.return?.().catch(() => undefined);
      }
      signal.throwIfAborted();
      if (pending.length === 0) {
        if (!answer.trim()) {
          const message = "Model completed without an answer or tool call";
          if (progress.blocked) return await finish("blocked", "unresolved_tool_failures");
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
      for (const call of pending) {
        const repeated = await dispatch(call, tools);
        if (signal.aborted) return await stopped();
        if (repeated) return await finish("blocked", "repeated_tool_failure");
      }
    }
    return await finish("blocked", "model_round_budget");
  } catch (error) {
    if (error instanceof Pause) return { turnId, status: "blocked", reason: error.reason, answer, rounds, calls, recovery: error.recovery };
    // A durable turn with an unjournaled result must remain resumable.
    if (durable && (error instanceof JournalError || journal.some(({ type, callId }) => type === "tool-intent" &&
      !journal.some((event) => event.type === "tool-result" && event.callId === callId)))) throw error;
    if (signal.aborted && !(error instanceof JournalError)) return await stopped();
    const code = error instanceof ToolError ? error.code : error instanceof JournalError ? "journal_error" : "turn_error";
    await emit("error", { code, message: error instanceof ToolError || error instanceof JournalError
      ? error.message.slice(0, 2048) : "Coding turn failed" });
    return await finish("failed", code);
  }
}
