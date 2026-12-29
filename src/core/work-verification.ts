import type { CheckEvidence, ExpectedCheck, RunEvent, WorkPlan, WorkSummary } from "../sdk/index.js";
import type { ToolResult } from "./coding-turn.js";

type SummaryCheck = WorkSummary["checks"][number];
const edits = new Set(["patch", "write", "mkdir"]);
const inspections = new Set(["read", "search", "vain_inspect"]);
const cancelled = new Set(["cancelled", "command_timeout", "tool_timeout"]);
const unknown = new Set(["outcome_unknown", "recovery_skip", "patch_outcome_unknown", "patch_conflict",
  "process_cleanup_failed", "tool_error", "interrupted_tool", ...cancelled]);
const pathKey = (path: string) => path.split("/").filter((part) => part && part !== ".").join("/");
export const checkLabel = ({ command, args }: ExpectedCheck) => [command, ...args].join(" ");

/** Recognize explicit, literal user-declared checks; never infer coverage from a command name or model prose. */
export function workPlan(instruction: string): WorkPlan | undefined {
  const checks: ExpectedCheck[] = [];
  for (const match of instruction.matchAll(/^\s*(?:Verify|Verificar)\s+([^\n`]+?)\s+(?:with|com)\s+`([^`\n]+)`[.!]?\s*$/gim)) {
    const rawPaths = match[1].trim().split(/\s*,\s*/);
    const paths = [...new Set(rawPaths.map(pathKey))];
    const [command, ...args] = match[2].trim().split(/\s+/);
    if (!/^[\w][\w.-]{0,127}$/.test(command) ||
        args.some((arg) => !/^[\w./:@=+-]{1,1024}$/.test(arg)) ||
        rawPaths.some((path) =>
          !/^[\w./@+-]{1,1024}$/.test(path) || path.startsWith("/") || path.split("/").includes("..") || !pathKey(path))) continue;
    const same = checks.find((check) => check.command === command && JSON.stringify(check.args) === JSON.stringify(args));
    const scope = [...new Set([...(same?.paths ?? []), ...paths])];
    if (scope.length > 8 || args.length > 32 || (!same && checks.length === 8)) {
      throw new RangeError("Declare at most eight checks, each with at most eight paths and 32 literal arguments.");
    }
    if (same) same.paths = scope;
    else checks.push({ paths, command, args });
  }
  // The full request remains the source of truth; these are verbatim constraint excerpts.
  const constraints = instruction.split(/(?<=[.!?])\s+|\n+/u).map((text) => text.trim())
    .filter((text) => /^(?:keep|do not|never|only|preserve|avoid|mant[eé]m|manter|n[aã]o|apenas|preserv\w*|evit\w*)\b/i.test(text))
    .slice(0, 8).map((text) => text.slice(0, 256));
  if (!checks.length && !/^\s*(?:please\s+)?(?:add|change|edit|fix|implement|refactor|write|update|remove|create|run|verify|alter\w*|corrig\w*|implement\w*|cri[ae]\w*|execut\w*)\b/i.test(instruction)) {
    return undefined;
  }
  return { objective: instruction, constraints, checks };
}

function argsOf(raw: string): Record<string, unknown> {
  try { return JSON.parse(raw) ?? {}; } catch { return {}; }
}

/** Journal projection: replay facts, not operations. Only the current task's lineage is supplied. */
export class WorkEvidence {
  private calls = new Map<string, { tool: string; raw: string }>();
  private intents = new Map<string, { tool: string; target: Record<string, unknown> }>();
  private edits = new Map<string, { id: string; hash?: string }>();
  private attempts = new Map<ExpectedCheck, { status: SummaryCheck["status"]; callId: string;
    code?: string; evidence?: CheckEvidence }>();
  private uncertain = new Map<string, { tool: string; target: Record<string, unknown> }>();
  private untrackedCommands = false;
  private knownFiles = new Map<string, string>();

  constructor(private readonly plan: WorkPlan | undefined,
    private readonly fingerprint?: (path: string) => string | undefined) {}

  check(tool: string, raw: string) {
    if (tool !== "run") return undefined;
    const { command, args, cwd } = argsOf(raw);
    if (cwd !== undefined && (typeof cwd !== "string" || !cwd || cwd.startsWith("/") || pathKey(cwd))) return;
    return this.plan?.checks.find((check) => command === check.command && JSON.stringify(args) === JSON.stringify(check.args));
  }

  snapshot(check: ExpectedCheck): CheckEvidence["inputs"] {
    return check.paths.flatMap((path) => {
      const fingerprint = this.fingerprint?.(path);
      const edit = this.edits.get(path);
      return fingerprint === undefined ? [] : [{ path, fingerprint,
        ...(edit?.hash && fingerprint.startsWith(`${edit.hash}:`) && { editId: edit.id }) }];
    });
  }

  matches(check: ExpectedCheck, inputs: CheckEvidence["inputs"]) {
    return inputs.length === check.paths.length && JSON.stringify(this.snapshot(check)) === JSON.stringify(inputs);
  }

  uncertainTarget(tool: string, target: Record<string, unknown>) {
    return [...this.uncertain.values()].some((prior) => {
      if (edits.has(tool) && edits.has(prior.tool) && typeof target.path === "string" && typeof prior.target.path === "string") {
        return pathKey(target.path) === pathKey(prior.target.path);
      }
      if (tool !== prior.tool) return false;
      if (tool === "run") {
        const key = ({ command, args, cwd = "." }: Record<string, unknown>) => JSON.stringify([command, args, cwd]);
        return key(target) === key(prior.target);
      }
      // Unknown add-on effects are opaque, even when the next arguments differ.
      return !inspections.has(tool);
    });
  }

  record({ type, data, callId, id, turnId }: RunEvent) {
    if (!data || !callId) return;
    const key = `${turnId}:${callId}`;
    if (type === "tool-call" && "argumentsRaw" in data) this.calls.set(key, { tool: data.toolName, raw: data.argumentsRaw });
    if (type === "tool-intent" && "toolName" in data && "target" in data && !inspections.has(data.toolName)) {
      this.intents.set(key, { tool: data.toolName, target: data.target });
    }
    if (type !== "tool-result" || !("result" in data)) return;
    const intent = this.intents.get(key);
    this.intents.delete(key);
    const call = this.calls.get(key);
    const tool = call?.tool ?? intent?.tool;
    if (!tool) return;
    const result = argsOf(data.result) as ToolResult;
    if (intent && (unknown.has(result.code ?? "") || typeof result.signal === "string")) this.uncertain.set(key, intent);
    if (edits.has(tool) && result.ok && result.changed === true && result.verified === true && typeof result.path === "string") {
      const path = pathKey(result.path);
      this.edits.set(path, { id, hash: typeof result.afterHash === "string" ? result.afterHash : undefined });
      this.knownFiles.set(path, result.path);
    }
    const check = call && this.check(tool, call.raw);
    if (check) {
      const status = result.ok && result.exitCode === 0 && result.signal == null
        ? data.checkEvidence?.stable ? "passed" : "stale"
        : cancelled.has(result.code ?? "") ? "cancelled"
          : result.code === "nonzero_exit" && typeof result.exitCode === "number" && result.exitCode !== 0 && result.signal == null ? "failed"
            : unknown.has(result.code ?? "") || typeof result.signal === "string" ? "unknown" : "unavailable";
      this.attempts.set(check, { status, callId, code: result.code, evidence: data.checkEvidence });
    } else if (intent?.tool === "run" && intent.target.mode !== "restricted" && typeof result.exitCode === "number") {
      this.untrackedCommands = true;
      // A general command may touch arbitrary dependencies. Its exit is not check evidence.
      for (const attempt of this.attempts.values()) if (attempt.status === "passed") attempt.status = "stale";
    }
  }

  facts(): Omit<WorkSummary, "state" | "nextStep"> {
    const unknownEffects = this.intents.size > 0 || this.uncertain.size > 0;
    const covered = new Set<string>();
    const checks: SummaryCheck[] = (this.plan?.checks ?? []).map((check) => {
      const attempt = this.attempts.get(check);
      if ([...this.intents.keys()].some((key) => {
        const call = this.calls.get(key);
        return call && this.check(call.tool, call.raw) === check;
      })) return { check, status: "unknown" };
      let status = attempt?.status ?? "not_run";
      if (status === "passed") {
        if (!attempt?.evidence || !this.matches(check, attempt.evidence.inputs)) status = "stale";
        else for (const { path, editId } of attempt.evidence.inputs) if (editId) covered.add(path);
      }
      return { check, status, ...(attempt && { callId: attempt.callId, ...(attempt.code && { code: attempt.code }) }) };
    });
    return { files: [...this.knownFiles.values()], checks, unknownEffects, untrackedCommands: this.untrackedCommands,
      verification: this.edits.size === 0 ? "not_applicable"
         : !unknownEffects && checks.every(({ status }) => status === "passed") &&
           [...this.edits.keys()].every((path) => covered.has(path)) ? "verified" : "unverified" };
  }
}

export function summarizeWork(facts: ReturnType<WorkEvidence["facts"]>, status: string, reason: string, paused = false): WorkSummary {
  const needed = facts.checks.find((check) => check.status !== "passed");
  const state = status !== "completed" || facts.unknownEffects ? "blocked_or_interrupted"
    : facts.verification === "verified" ? "changed_verified" : facts.files.length ? "changed_unverified" : "unchanged";
  const nextStep = paused
    ? facts.unknownEffects ? "Inspect the unknown effects before using /resume; do not retry blindly."
      : "Use /resume to decide the pending operation and continue with the recorded results."
    : facts.unknownEffects ? `Inspect the affected paths or command effects before taking further action; do not replay them.${
      needed ? " Only rerun the required check once it is safe." : ""}`
      : needed ? `Review the recorded evidence and run the required check on the current files: ${checkLabel(needed.check)}.`
        : reason === "empty_response" ? facts.verification === "verified"
          ? "Review the recorded edits and checks, then use /continue for unfinished work."
          : "Review the recorded operations, then run relevant checks or use /continue for unfinished work."
          : reason === "context_budget" ? "Choose a model with a larger effective context in /models."
            : reason.endsWith("_budget") || ["provider_idle_timeout", "stagnant_inspection"].includes(reason)
              ? "Review the recorded work, then use /continue for the remaining steps."
          : status !== "completed" ? "Review the last operation in /summary before deciding what to retry."
                : state === "changed_unverified" ? "Run a relevant check covering the changed files." : undefined;
  return { ...facts, state, ...(nextStep && { nextStep }) };
}
