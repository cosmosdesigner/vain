import { createHash, randomUUID } from "node:crypto";
import { runExecutionTurn, ToolError, type ExecutionTool } from "../core/execution-turn.js";
import { stable } from "../core/progress-tracker.js";
import type { InternalRequest, StreamEvent, StreamProvider } from "../providers/internal-types.js";
import type * as API from "./engine.js";

const resourceLimit = 256 * 1024;
const contextLimit = 1024 * 1024;
const contextReserve = 8192;
const effects = ["read", "write", "external"] as const;
const keyOf = ({ sessionId, turnId }: API.EngineIdentity) => JSON.stringify([sessionId, turnId]);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");

function json<T>(value: T, maxBytes?: number): T {
  const text = JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "function" || typeof item === "symbol" || typeof item === "number" && !Number.isFinite(item)) {
      throw new TypeError("Expected finite JSON data");
    }
    return item;
  });
  if (maxBytes !== undefined && Buffer.byteLength(text) > maxBytes) throw new RangeError("Runtime JSON data exceeds its size limit");
  return JSON.parse(text);
}

function memoryJournal(): API.EngineJournal {
  const turns = new Map<string, API.EngineEvent[]>();
  return {
    async appendEvents(sessionId, turnId, events) {
      const key = keyOf({ sessionId, turnId });
      turns.set(key, [...(turns.get(key) ?? []), ...structuredClone(events)]);
    },
    async readSession(sessionId, turnId) {
      return structuredClone(turns.get(keyOf({ sessionId, turnId })) ?? null);
    },
  };
}

function messages(request: InternalRequest): API.EngineMessage[] {
  const result: API.EngineMessage[] = [];
  for (const { role, content, toolCallId, toolName } of request.messages) {
    if (role === "assistant" && toolCallId && toolName) {
      const call = { name: toolName, callId: toolCallId, input: JSON.parse(content) as API.EngineArguments };
      const last = result.at(-1);
      if (last?.role === "assistant") result[result.length - 1] = { ...last, calls: [...(last.calls ?? []), call] };
      else result.push({ role, text: "", calls: [call] });
    } else if (role === "tool" && toolCallId && toolName) {
      result.push({ role, callId: toolCallId, name: toolName, result: JSON.parse(content) });
    } else if (role !== "tool") result.push({ role, text: content });
  }
  return result;
}

function approvalFor(identity: API.EngineIdentity, callId: string, target: Record<string, unknown>): API.EngineApproval {
  const { sessionId, turnId } = identity;
  return { sessionId, turnId, callId, tool: target.tool as string, input: target.input as API.EngineArguments,
    permissions: target.permissions as string[], effect: target.effect as API.EngineEffect,
    id: digest([sessionId, turnId, callId, target]) };
}

function resumeContext(events: readonly API.EngineEvent[]) {
  const start = events.find(({ type }) => type === "start")?.data;
  return start && "instruction" in start && start.runtime?.version === 1 ? start : undefined;
}

function readResult(identity: API.EngineIdentity, events: readonly API.EngineEvent[]): API.EngineResult | null {
  const { sessionId, turnId } = identity;
  const last = events.findLast(({ type, data }) => type === "complete" || (data &&
    ("runtimePause" in data || "runtimeResumed" in data)));
  const data = last?.data;
  if (!data || !("runtimePause" in data || "status" in data)) return null;
  const details = "runtimePause" in data ? data.runtimePause : data;
  const { status, reason, rounds, calls, answer = "" } = details;
  const result: API.EngineResult = { sessionId, turnId, status, reason, rounds, calls, answer, resumable: "runtimePause" in data };
  const usage = last?.diagnostics?.usage;
  if (usage) result.usage = usage;
  const verification = events.findLast(({ data }) => data && "runtimeVerification" in data)?.data;
  if (verification && "runtimeVerification" in verification) result.verification = verification.runtimeVerification;
  const settled = new Set(events.flatMap(({ type, callId }) => type === "tool-result" && callId ? [callId] : []));
  if (reason === "approval_required") {
    const pending = events.findLast(({ type, callId, data }) => type === "approval" && callId && !settled.has(callId) &&
      data && "decision" in data && data.decision === "pending")?.data;
    if (pending && "request" in pending && pending.request.callId) {
      result.approval = approvalFor(identity, pending.request.callId, pending.request.target);
    }
  }
  if (result.resumable) {
    const unknown = events.find(({ type, callId, data }) => type === "tool-intent" && callId && !settled.has(callId) &&
      data && "intent" in data && (data.intent?.effect === "write" || data.intent?.effect === "external"));
    if (unknown?.callId && unknown.data && "target" in unknown.data && "intent" in unknown.data) {
      const { target, intent } = unknown.data;
      result.unknownEffect = { sessionId, turnId, callId: unknown.callId, tool: target.tool as string, input: target.input as API.EngineArguments,
        effect: intent!.effect as API.EngineUnknownEffect["effect"] };
    }
  }
  return result;
}

export function createEngineImplementation(options: API.EngineOptions): API.Engine {
  const { model, policy, approve, verify, hooks, journal = memoryJournal() } = options;
  const initialBudget = { ...options.budget };
  const definitions = new Map<string, { definition: API.EngineToolDefinition; execute: API.EngineTool["execute"]; schemaHash: string }>();
  for (const { execute, ...tool } of options.tools ?? []) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name) || definitions.has(tool.name)) throw new TypeError(`Invalid or duplicate tool name: ${tool.name}`);
    if (!effects.includes(tool.effect) || !Array.isArray(tool.permissions) ||
        tool.permissions.some((permission) => typeof permission !== "string" || !permission.trim()) ||
        typeof tool.description !== "string" || typeof execute !== "function" ||
        !tool.inputSchema || typeof tool.inputSchema !== "object" || Array.isArray(tool.inputSchema)) {
      throw new TypeError(`Invalid tool definition: ${tool.name}`);
    }
    const definition = json({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
      permissions: [...new Set(tool.permissions)].sort(), effect: tool.effect, revision: tool.revision });
    definitions.set(tool.name, { definition, execute, schemaHash: digest(definition.inputSchema) });
  }
  const active = new Set<string>();

  function launch(identity: API.EngineIdentity, input: API.EngineRunInput | API.EngineResumeInput): API.EngineRun {
    if (!identity.sessionId || !identity.turnId) throw new TypeError("Non-empty session and turn IDs are required");
    const key = keyOf(identity);
    if (active.has(key)) throw new Error("Runtime turn already has an active writer");
    const controller = new AbortController();
    const signal = input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal;
    const operation = { ...input };
    if ("objective" in operation) {
      operation.resources = json(operation.resources ?? {}, resourceLimit);
      if (!operation.resources || typeof operation.resources !== "object" || Array.isArray(operation.resources)) {
        throw new TypeError("Runtime resources must be an object");
      }
      operation.budget = { ...initialBudget, ...operation.budget };
    } else if (operation.approval !== undefined) operation.approval = { ...operation.approval };
    const drive = async () => {
      if (!("objective" in operation) && operation.approval &&
          (typeof operation.approval.id !== "string" || !operation.approval.id ||
            (operation.approval.decision !== "allow" && operation.approval.decision !== "deny"))) {
        throw new TypeError("Runtime approval requires an ID and an explicit allow or deny decision");
      }
      const loaded = await journal.readSession(identity.sessionId, identity.turnId);
      let prior: readonly API.EngineEvent[] = [];
      let objective: string;
      let budget: Partial<API.EngineBudget>;
      let resources: API.EngineResources;
      let verifyRequired = !!verify;
      if ("objective" in operation) {
        if (loaded?.length) throw new Error("Runtime turn already exists; use resume");
        if (typeof operation.objective !== "string" || !operation.objective.trim()) throw new TypeError("A runtime objective is required");
        objective = operation.objective;
        resources = operation.resources!;
        budget = operation.budget!;
      } else {
        const start = loaded && resumeContext(loaded);
        if (!loaded || !start?.runtime) throw new Error("Runtime turn not found");
        const settled = readResult(identity, loaded);
        if (settled && !settled.resumable) return settled;
        prior = loaded;
        objective = start.instruction;
        resources = start.runtime.resources;
        budget = start.budget ?? {};
        verifyRequired ||= start.runtime.verifyRequired;
      }
      const provider: StreamProvider = {
        id: "runtime-callback",
        async *stream(request, streamSignal): AsyncGenerator<StreamEvent> {
          const currentSignal = streamSignal ?? signal;
          const response = await model({ ...identity, objective, resources: structuredClone(resources), messages: messages(request),
            tools: (request.tools ?? []).map(({ name }) => structuredClone(definitions.get(name)!.definition)), signal: currentSignal });
          currentSignal.throwIfAborted();
          if (!response || (response.text !== undefined && typeof response.text !== "string") ||
              (response.calls !== undefined && !Array.isArray(response.calls))) throw new ToolError("invalid_model_response", "Invalid model response");
          if (response.text) yield { type: "delta", content: response.text };
          for (const [index, call] of (response.calls ?? []).entries()) {
            if (!call || typeof call.name !== "string" || !call.input || typeof call.input !== "object" || Array.isArray(call.input)) {
              throw new ToolError("invalid_model_response", "Model calls require a name and a JSON object input");
            }
            yield { type: "tool-call", name: call.name, argumentsRaw: JSON.stringify(json(call.input)), index };
          }
          yield { type: "complete", usage: response.usage };
        },
      };
      const tools: ExecutionTool[] = [...definitions.values()].map(({ definition, execute, schemaHash }) => ({
        definition,
        prepare(input, callId) {
          if (!callId) throw new TypeError("Runtime tool execution requires a call ID");
          const target = { tool: definition.name, input, permissions: definition.permissions, effect: definition.effect,
            revision: definition.revision ?? null, schemaHash };
          return {
            effect: definition.effect, target,
            request: { reason: `Execute consumer tool ${definition.name}` },
            async execute(toolSignal) {
              const observed = json(await execute(structuredClone(input) as API.EngineArguments,
                { ...identity, callId, resources: structuredClone(resources), signal: toolSignal }), resourceLimit);
              if (!observed || typeof observed.ok !== "boolean" ||
                  (observed.code !== undefined && typeof observed.code !== "string") ||
                  (observed.outcome !== undefined && observed.outcome !== "known" && observed.outcome !== "unknown")) {
                throw new ToolError("invalid_tool_result", "Tool must return a JSON result with a known or explicitly unknown outcome");
              }
              return observed;
            },
          };
        },
      }));
      const suppliedApproval = "objective" in operation ? undefined : operation.approval;
      const recordedApproval = suppliedApproval && prior.findLast(({ type, callId, data }) =>
        type === "approval" && callId && data && "request" in data &&
        approvalFor(identity, callId, data.request.target).id === suppliedApproval.id)?.data;
      await runExecutionTurn({
        ...identity, model: provider.id, instruction: objective, budget, signal,
        onEvent(event) {
          try { hooks?.onEvent?.(structuredClone(event)); } catch { /* observer only */ }
          try { operation.onEvent?.(event); } catch { /* observer only */ }
        },
        async approve(request, approvalSignal) {
          const approval = approvalFor(identity, request.callId!, request.target);
          if (suppliedApproval) return recordedApproval && "decision" in recordedApproval && recordedApproval.decision === "pending" &&
            suppliedApproval.id === approval.id ? suppliedApproval.decision : "pending";
          return await approve?.(approval, approvalSignal) ?? "pending";
        },
      }, {
        store: journal, provider, modelBudget: { contextTokens: contextLimit - Buffer.byteLength(JSON.stringify(resources)),
          reserveTokens: contextReserve },
        tools: () => tools,
        decide(request) {
          if (!("callId" in request) || typeof request.callId !== "string" || !("target" in request)) return "deny";
          const approval = approvalFor(identity, request.callId, request.target as Record<string, unknown>);
          if (!policy) return approval.effect === "read" && !approval.permissions.length ? "allow" : "pending";
          try {
            const decision = policy(structuredClone(approval));
            return decision === "allow" || decision === "pending" ? decision : "deny";
          } catch { return "deny"; }
        },
        resume: prior.length ? { turnId: identity.turnId, events: prior } : undefined,
        resources, verifyRequired,
        acknowledgeUnknownEffect: "objective" in operation ? undefined : operation.acknowledgeUnknownEffect,
        verify: verify && (async (answer, events, verificationSignal) => {
          try {
            const verification = json(await verify({ ...identity, objective, answer, resources: structuredClone(resources),
              events: structuredClone(events), signal: verificationSignal }), resourceLimit);
            return typeof verification?.ok === "boolean" && (verification.reason === undefined || typeof verification.reason === "string")
              ? verification : { ok: false, reason: "invalid_verification" };
          } catch {
            verificationSignal.throwIfAborted();
            return { ok: false, reason: "verifier_error" };
          }
        }),
        reserve: hooks?.reserve && (async (kind, operationSignal, callId) =>
          await hooks.reserve!({ ...identity, kind, callId, signal: operationSignal }) === true),
      });
      const committed = await journal.readSession(identity.sessionId, identity.turnId);
      const result = committed && readResult(identity, committed);
      if (!result) throw new Error("Runtime journal did not return the committed result");
      return result;
    };
    active.add(key);
    const result = Promise.resolve().then(() => journal.withTurn ? journal.withTurn({ ...identity }, drive) : drive())
      .finally(() => { active.delete(key); });
    return { ...identity, result, cancel() { controller.abort(); } };
  }
  return {
    run(input) { return launch({ sessionId: input.sessionId ?? randomUUID(), turnId: input.turnId ?? randomUUID() }, input); },
    resume(input) { return launch({ sessionId: input.sessionId, turnId: input.turnId }, input); },
    async result(identity) {
      const events = await journal.readSession(identity.sessionId, identity.turnId);
      return events && resumeContext(events) ? readResult(identity, events) : null;
    },
  };
}
