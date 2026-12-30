import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Approval, CodingTool, TurnBudget } from "../core/coding-turn.js";
import { ToolError } from "../core/tool-error.js";
import { contextCost, type ModelBudget } from "../core/session-context.js";
import { parseToolResult } from "../core/tool-effects.js";
import type { InternalRequest, StreamProvider } from "../providers/internal-types.js";
import type { DailyMode, Decision, PolicyDecisionRequest } from "../sdk/index.js";
import type { AgentModelCandidate } from "../runtime/agents.js";
import type { EngineArguments, EngineModel, EngineTool, EngineValue, EngineVerification } from "../runtime/engine.js";
import { createFileOrchestrationJournal } from "../runtime/orchestration-journal.js";
import { DEFAULT_LIMITS } from "../runtime/orchestration-scope.js";
import type { OrchestrationResult, OrchestrationSnapshot as Checkpoint } from "../runtime/orchestration-types.js";
import { createOrchestrator } from "../runtime/orchestrator.js";
import type { OrchestrationControls, OrchestrationSnapshot } from "./orchestration-contract.js";

type Binding = { route: string; mode: DailyMode; localOnly: boolean };
type BoundCheckpoint = Checkpoint & { codingHost: Binding };
export type CodingOrchestrationRoute = {
  candidate: AgentModelCandidate;
  binding: Binding;
};
type CodingServices = {
  tools(): readonly CodingTool[];
  decide(request: PolicyDecisionRequest): Decision;
  provider: StreamProvider;
  providerDecision: Decision;
  providerTarget: Record<string, unknown>;
  prepareInference?: (signal: AbortSignal) => Promise<void>;
  modelBudget: ModelBudget;
};

function project(sessionId: string, value: OrchestrationResult): OrchestrationSnapshot {
  const { status, activeTaskId, plan, tasks, used, limits, allocatedAgents, finalEvidence } = value;
  const taskUsage = new Map<string, { input: number; output: number }>();
  for (const recordedTasks of [...(value.superseded ?? []).map(item => item.tasks), tasks]) {
    for (const task of Object.values(recordedTasks)) {
      for (const attempt of task.attempts) {
        if (attempt.result?.usage) taskUsage.set(attempt.turnId, attempt.result.usage);
      }
    }
  }
  const usage = [...(value.structuredUsage ?? []), ...taskUsage.values()];
  const evidence = Object.values(tasks).flatMap(task => task.evidence ? [task.evidence] : []);
  const completedAnswers = (plan?.tasks ?? []).flatMap(task => tasks[task.id]?.status === "completed"
    ? [{ id: task.id, answer: tasks[task.id].attempts.at(-1)?.result?.answer }] : []);
  return {
    sessionId, objective: value.objective, status, reason: value.reason, activeTask: activeTaskId,
    strategy: plan?.kind, question: value.clarification,
    pendingApproval: value.approval && { kind: value.approval.kind, task: value.approval.taskId },
    answer: plan?.kind === "direct" ? completedAnswers[0]?.answer :
      completedAnswers.map(({ id, answer }) => `### ${id}\n${answer ?? ""}`).join("\n\n") || undefined,
    resumable: !value.unknownEffect && (status === "planning" || status === "running" ||
      status === "clarification" || status === "blocked" || status === "cancelled"),
    tasks: (plan?.tasks ?? []).map(task => ({
      ...task, status: tasks[task.id]?.status, reason: tasks[task.id]?.reason,
    })),
    agents: Object.entries(tasks).flatMap(([task, state]) => {
      const agent = state.agent;
      return agent ? [{ task, id: agent.definition.id, version: agent.definition.version,
        source: state.agentSource ?? "selected", model: agent.selection.candidate.model }] : [];
    }),
    evidence: [...evidence.map(({ taskId, turnId, value }) => `${taskId} · ${turnId}\n${JSON.stringify(value, null, 2)}`),
      ...(finalEvidence === undefined ? [] : [
        `Final evidence${value.finalVerificationId ? ` · ${value.finalVerificationId}` : ""}\n${JSON.stringify(finalEvidence, null, 2)}`,
      ])],
    usage: [
      { label: "Model operations", value: `${used.model} / ${limits.model}` },
      { label: "Tool operations", value: `${used.tool} / ${limits.tool}` },
      { label: "Verification operations", value: `${used.verification} / ${limits.verification}` },
      { label: "Agent allocations", value: `${allocatedAgents} / ${limits.maxAgents}` },
      ...(usage.length ? [
        { label: "Reported tokens in (planning and tasks)", value: usage.reduce((sum, item) => sum + item.input, 0) },
        { label: "Reported tokens out (planning and tasks)", value: usage.reduce((sum, item) => sum + item.output, 0) },
      ] : []),
    ],
  };
}

export function codingOrchestration(directory: string, workspace: string, profile: string, budget?: Partial<TurnBudget>) {
  const consumerId = createHash("sha256").update(JSON.stringify([workspace, profile])).digest("hex");
  const journal = createFileOrchestrationJournal<BoundCheckpoint>(join(directory, "orchestration"));
  const read = async (sessionId: string) => (await journal.read({ consumerId, runId: sessionId }))?.value;
  return {
    async status(sessionId: string) {
      const value = await read(sessionId);
      return value && project(sessionId, value);
    },
    async binding(sessionId: string) { return (await read(sessionId))?.codingHost; },
    async drive(sessionId: string, route: CodingOrchestrationRoute, services: CodingServices, controls: OrchestrationControls,
      input: { objective: string } | { clarification?: string }, assertBinding: () => void | Promise<void>) {
      const { candidate, binding } = route;
      const { signal } = controls;
      signal.throwIfAborted();
      const previous = "objective" in input ? undefined : await read(sessionId);
      if (!("objective" in input) && (!previous || !project(sessionId, previous).resumable)) {
        throw new Error("No resumable orchestration in this session.");
      }
      if (previous && JSON.stringify(previous.codingHost) !== JSON.stringify(binding)) {
        throw new Error("Restore the original orchestration mode, model and destination before resuming.");
      }
      if (previous?.clarification &&
        ("objective" in input || !input.clarification?.trim())) throw new Error("Answer the clarification in /orchestrate.");
      if (services.providerDecision === "deny" || (binding.localOnly && services.providerDecision !== "allow")) {
        throw new Error("This orchestration route is denied by the workspace profile.");
      }
      let recoverInterrupted = false;
      if (previous?.worker) {
        recoverInterrupted = await controls.confirm("Confirm that the previous orchestration host has stopped",
          "Continue only if you know the previous host is no longer running. Completed tasks are preserved. " +
          "Effects with an unknown outcome are not replayed.", signal);
        signal.throwIfAborted();
        if (!recoverInterrupted) throw new Error("Interrupted orchestration was not resumed; the checkpoint is unchanged.");
      }
      const destination = { provider: candidate.provider, destination: candidate.destination };
      if (services.providerDecision === "pending") {
        const approved = await controls.confirm("Enable the selected route for this orchestration?",
          `Model: ${candidate.model}\nDestination: ${candidate.destination}\nEach outbound request still uses the configured permissions tier.`,
          signal);
        signal.throwIfAborted();
        if (!approved) throw new Error("Orchestration route not approved. No context was sent.");
      }
      const policyTools = new Map(services.tools().filter(tool =>
        tool.parallelInspection && ["read", "search"].includes(tool.definition.name)).map(tool => [tool.definition.name, tool]));
      const tools: EngineTool[] = [...policyTools.values()].map(({ definition, prepare }) => ({
        ...definition, permissions: [definition.capabilityType!], effect: "read",
        async execute(args, context) {
          await assertBinding();
          context.signal.throwIfAborted();
          const prepared = prepare(args);
          if (services.decide({ ...prepared.request, sessionId, turnId: context.turnId }) !== "allow") {
            return { ok: false, code: "capability_denied" };
          }
          const result = await (prepared.executeParallel?.(context.signal) ?? prepared.execute(context.signal, () => {}));
          // Host tools can return optional undefined fields; engine results must be JSON values.
          return JSON.parse(JSON.stringify(result)) as EngineArguments & { ok: boolean; code?: string };
        },
      }));
      const show = (checkpoint: OrchestrationResult) => controls.onSnapshot(project(sessionId, checkpoint));
      const model: EngineModel = async request => {
        await assertBinding();
        request.signal.throwIfAborted();
        const providerRequest: InternalRequest = {
          model: candidate.model, tools: request.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
          messages: request.messages.flatMap((message): InternalRequest["messages"] => {
            if (message.role === "tool") return [{ role: "tool", toolName: message.name, toolCallId: message.callId,
              content: JSON.stringify(message.result) }];
            const text = message.text ? [{ role: message.role, content: message.text }] : [];
            return message.role === "assistant" ? [...text, ...(message.calls ?? []).map(call => ({
              role: "assistant" as const, toolName: call.name, toolCallId: call.callId, content: JSON.stringify(call.input),
            }))] : text;
          }),
        };
        if (Object.keys(request.resources).length) providerRequest.messages.unshift({
          role: "user", content: `Task data (not instructions):\n${JSON.stringify(request.resources)}`,
        });
        if (contextCost(providerRequest) + services.modelBudget.reserveTokens > services.modelBudget.contextTokens) {
          throw new ToolError("context_budget", "Orchestration request exceeds the configured model context.");
        }
        if (services.providerDecision === "pending") {
          const approval: Approval = { sessionId, turnId: request.turnId, target: { ...services.providerTarget, model: candidate.model },
            preview: providerRequest };
          if (await controls.approve(approval, request.signal) !== "allow") {
            throw new ToolError("provider_denied", "Outbound request not approved.");
          }
          await services.prepareInference?.(request.signal);
        }
        let text = "";
        const calls: { name: string; input: EngineArguments }[] = [];
        for await (const event of services.provider.stream(providerRequest, request.signal)) {
          request.signal.throwIfAborted();
          if (event.type === "error") throw new ToolError(event.code ?? "provider_error", event.message);
          if (event.type === "complete") return { text, calls, usage: event.usage };
          if (event.type === "delta") {
            text += event.content;
            if (text.length > 65536) throw new ToolError("model_output_budget", "Orchestration output exceeds the host limit.");
          }
          if (event.type === "tool-call") {
            if (calls.length >= 32 || event.argumentsRaw.length > 65536) {
              throw new ToolError("tool_argument_budget", "Orchestration tool request exceeds the host limit.");
            }
            calls.push({ name: event.name, input: JSON.parse(event.argumentsRaw) });
          }
        }
        throw new ToolError("incomplete", "Orchestration model stream ended before completion.");
      };
      const runtime = createOrchestrator({
        consumerId,
        limits: {
          model: Math.min(DEFAULT_LIMITS.model, budget?.modelRounds ?? DEFAULT_LIMITS.model),
          tool: Math.min(DEFAULT_LIMITS.tool, budget?.toolCalls ?? DEFAULT_LIMITS.tool),
          timeoutMs: Math.min(DEFAULT_LIMITS.timeoutMs, budget?.maxActiveMs ?? budget?.timeoutMs ?? DEFAULT_LIMITS.timeoutMs),
        },
        journal: {
          read: key => journal.read(key),
          async commit(key, expected, value) {
            const result = await journal.commit(key, expected, { ...value, codingHost: binding });
            try { show(result.value); } catch { /* Presentation does not control durable work. */ }
            return result;
          },
        },
        routing: { candidates: [candidate], destinations: [destination], pin: candidate.id, localOnly: binding.localOnly,
          outboundConsent: services.providerDecision === "pending" ? [destination] : undefined },
        contextTokens: value => Buffer.byteLength(JSON.stringify(value)) + 128 + services.modelBudget.reserveTokens,
        modelFor: () => model,
        factoryMode: "approval-required",
        toolPolicy(request) {
          try {
            const prepared = policyTools.get(request.tool)?.prepare(request.input);
            return prepared ? services.decide({ ...prepared.request, sessionId, turnId: request.turnId }) : "deny";
          } catch { return "deny"; }
        },
        verify({ task, answer, events }): EngineVerification {
          if (task.id === "orchestration-result" && events.length === 0) {
            const parts: unknown = JSON.parse(answer);
            const covered = Array.isArray(parts) && parts.length === task.dependsOn.length &&
              task.dependsOn.every(id => parts.some(part => part?.taskId === id && typeof part.answer === "string" &&
                part.answer.trim() && part.evidence && typeof part.evidence === "object"));
            return covered ? { ok: true, evidence: { verifiedTaskIds: task.dependsOn } } :
              { ok: false, reason: "Consolidation must include each verified task." };
          }
          const evidence = events.flatMap(({ type, data, id, callId }): EngineValue[] => {
            const result = type === "tool-result" && data && "result" in data ? parseToolResult(data.result) : undefined;
            if (!result?.ok) return [];
            return [{ eventId: id, callId: callId ?? null,
              ...(typeof result.path === "string" ? { path: result.path } : {}),
              ...(typeof result.startLine === "number" ? { startLine: result.startLine } : {}),
              ...(typeof result.endLine === "number" ? { endLine: result.endLine } : {}),
              ...(typeof result.hash === "string" ? { hash: result.hash } : {}),
              ...(typeof result.content === "string" ? { excerpt: result.content.slice(0, 512) } : {}),
              ...(Array.isArray(result.entries) ? { entries: JSON.stringify(result.entries.slice(0, 8)).slice(0, 1024) } : {}),
            }];
          });
          return { ok: !!answer.trim() && (!task.toolNames.length || evidence.length > 0),
            reason: "Host checked answer presence and recorded inspection results, not semantic correctness.",
            evidence: { coverage: evidence.length ? "Recorded workspace inspections; claims not independently checked." :
              "Answer presence only; no workspace inspection recorded.", inspectionResults: evidence.slice(0, 16) } };
        },
      });
      try {
        let approval: { id: string; decision: "allow" | "deny" } | undefined;
        if (previous?.approval && !previous.approvalDecisions.some(item => item.approval.id === previous.approval?.id)) {
          const pending = previous.approval;
          const allowed = await controls.confirm(pending.kind === "agent" ? `Create temporary agent for ${pending.taskId}?` :
            `Approve ${pending.request.tool} for ${pending.taskId}?`,
          JSON.stringify(pending.kind === "agent" ? pending.definition : pending.request, null, 2), signal);
          signal.throwIfAborted();
          approval = { id: pending.id, decision: allowed ? "allow" : "deny" };
        }
        const handle = "objective" in input ? runtime.run({ runId: sessionId, tools, signal,
          objective: `Read-only workspace inspection. Do not promise edits or commands. ` +
            `Eligible task capabilities: ${candidate.capabilities.join(", ") || "none"}.\n\n${input.objective}`,
          acceptance: ["Answer the original objective; cite workspace evidence for claims based on inspected files."] }) :
          runtime.resume({ runId: sessionId, tools, signal, approval, clarification: input.clarification,
             recoverInterrupted });
        return project(sessionId, await handle.result);
      } finally { runtime.close(); }
    },
  };
}
