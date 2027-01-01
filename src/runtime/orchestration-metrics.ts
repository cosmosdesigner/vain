import type { OrchestrationAttempt, OrchestrationResult, OrchestrationTaskState } from './orchestration-types.js';

export interface OrchestrationMetrics {
  status: OrchestrationResult['status'];
  /** Task states in the current plan only. */
  tasks: Record<OrchestrationTaskState['status'], number>;
  /** Distinct task attempts across current and superseded plans. */
  attempts: number;
  /** Recorded budget reservations, not necessarily completed operations. */
  used: OrchestrationResult['used'];
  allocatedAgents: number;
  corrections: number;
  replans: number;
  usage: {
    structuredRoundsWithUsage: number;
    taskRoundsWithUsage: number;
  };
}

function isCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Internal projection shared with the coding host; token subtotals stay out of runtime/v1. */
export function collectOrchestrationUsage(
  result: Pick<OrchestrationResult, 'tasks'> & Partial<Pick<OrchestrationResult, 'superseded' | 'structuredUsage'>>,
) {
  // Completed tasks can be carried into a new plan. Prefer the most recent copy of each attempt.
  const attempts = new Map<string, OrchestrationAttempt>();
  for (const states of [...(result.superseded ?? []).map(plan => plan.tasks), result.tasks]) {
    for (const task of Object.values(states)) {
      for (const attempt of task.attempts) attempts.set(attempt.turnId, attempt);
    }
  }
  let reportedInput = 0;
  let reportedOutput = 0;
  let taskRoundsWithUsage = 0;
  for (const { result: outcome } of attempts.values()) {
    const usage = outcome?.usage;
    if (outcome && usage && isCount(usage.input) && isCount(usage.output) &&
      isCount(usage.reportedRounds) && usage.reportedRounds > 0 &&
      isCount(outcome.rounds) && usage.reportedRounds <= outcome.rounds) {
      taskRoundsWithUsage += usage.reportedRounds;
      reportedInput += usage.input;
      reportedOutput += usage.output;
    }
  }

  const structuredTurns = new Set<string>();
  for (const { turnId, input, output } of result.structuredUsage ?? []) {
    if (attempts.has(turnId) || structuredTurns.has(turnId) || !isCount(input) || !isCount(output)) continue;
    structuredTurns.add(turnId);
    reportedInput += input;
    reportedOutput += output;
  }
  return {
    attempts: attempts.size,
    usage: { structuredRoundsWithUsage: structuredTurns.size, taskRoundsWithUsage },
    reportedTokens: (structuredTurns.size || taskRoundsWithUsage) && isCount(reportedInput) && isCount(reportedOutput)
      ? { input: reportedInput, output: reportedOutput } : undefined,
  };
}

/** Project a runtime result into aggregate counts without exporting any token totals or per-run identifiers. */
export function summarizeOrchestration(result: OrchestrationResult): OrchestrationMetrics {
  const tasks = { pending: 0, running: 0, blocked: 0, completed: 0, failed: 0 };
  for (const task of Object.values(result.tasks)) tasks[task.status]++;

  const { attempts, usage } = collectOrchestrationUsage(result);
  const { model, tool, verification } = result.used;
  return {
    status: result.status, tasks, attempts, used: { model, tool, verification },
    allocatedAgents: result.allocatedAgents, corrections: result.corrections, replans: result.replans,
    usage,
  };
}
