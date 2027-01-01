import { runTurnLoop, type TurnInput, type TurnOutcome } from "./execution-turn.js";
import { buildContext } from "./session-context.js";
import { confirmedChange, observedExit, parseToolResult } from "./tool-effects.js";
import { summarizeWork, WorkEvidence, workPlan } from "./work-verification.js";
import type { RunEvent } from "../sdk/index.js";
import type { Inspector } from "../sdk/inspection.js";

export { ToolError } from "./tool-error.js";
export type {
  Approval, ExecutionTool as CodingTool, PreparedTool, RecoveryRequest, ResumeInput, ToolResult,
  TurnBudget, TurnInput, TurnOutcome,
} from "./execution-turn.js";

type LoopServices = Parameters<typeof runTurnLoop>[1];
type TurnServices = Omit<LoopServices, "durable"> & {
  inspector?: Inspector;
  chatOnly?: true;
  fingerprint?(path: string, sessionId: string, turnId: string): string | undefined;
  durable?: NonNullable<LoopServices["durable"]> & { output(ref: string): Promise<string | null> };
};

function workspaceSummary(events: readonly RunEvent[], toolResults: string) {
  const tools = new Map<string, string>();
  let changes = 0, exits = 0;
  for (const { type, data, turnId, callId } of events) {
    if (!data || !callId) continue;
    const key = JSON.stringify([turnId, callId]);
    if (type === "tool-call" && "argumentsRaw" in data) tools.set(key, data.toolName);
    if (type !== "tool-result" || !("result" in data)) continue;
    const result = parseToolResult(data.result);
    const tool = tools.get(key);
    if (result && tool && confirmedChange(tool, result)) changes++;
    if (result && tool === "run" && observedExit(result)) exits++;
  }
  return `${toolResults} Verified file edits: ${changes} (published bytes only). Command exits recorded: ${exits}. See /summary for details.`;
}

/** Workspace adapter for the shared turn loop. Coding evidence is not part of headless execution. */
export function runCodingTurn(input: TurnInput, services: TurnServices): Promise<TurnOutcome> {
  return runTurnLoop(input, services, {
    coding({ sessionId, turnId }, instruction, prior, start) {
      const plan = services.chatOnly ? undefined : start && "instruction" in start
        ? start.plan ?? workPlan(start.instruction) : workPlan(instruction);
      const evidence = new WorkEvidence(plan, (path) => services.fingerprint?.(path, sessionId, turnId));
      for (const event of prior) evidence.record(event);
      return {
        plan,
        record: event => evidence.record(event),
        check: (name, raw) => evidence.check(name, raw),
        snapshot: check => evidence.snapshot(check),
        matches: (check, inputs) => evidence.matches(check, inputs),
        uncertainTarget: (name, target) => evidence.uncertainTarget(name, target),
        // An observed exit from a different command cannot satisfy an explicit requirement, but
        // a nonzero exit from that command need not block an independently passing check.
        ignoreFailure: (name, result, check) =>
          !!plan?.checks.length && name === "run" && !check && !result.ok && observedExit(result),
        settle(status, reason) {
          const facts = evidence.facts();
          if ((status === "completed" || reason === "unresolved_tool_failures") && facts.checks.some(check => check.status !== "passed")) {
            status = "blocked";
            reason = "required_check_incomplete";
          }
          if (status === "completed" && evidence.hasUnacknowledgedEffects) {
            status = "blocked";
            reason = "unconfirmed_tool_effects";
          } else if (status === "completed" && facts.unknownEffects) {
            // A separately approved retry does not establish the outcome of the original effect.
            reason = "final_answer_with_unknown_effects";
          }
          return { status, reason, work: summarizeWork(facts, status, reason) };
        },
        pause: reason => summarizeWork(evidence.facts(), "blocked", reason, true),
        summary: workspaceSummary,
        context(model, tools, history, budget, guidance) {
          const checks = plan?.checks.length ? evidence.facts().checks : [];
          const checkGuidance = checks.some(({ status }) => status !== "not_run")
            ? `\nDeclared checks (in request order): ${checks.map(({ status }) => status).join(", ")}. Reuse passing checks only for the recorded file state.` : "";
          return buildContext(model, tools, history, budget, services.inspector, guidance + checkGuidance, services.chatOnly);
        },
      };
    },
  });
}
