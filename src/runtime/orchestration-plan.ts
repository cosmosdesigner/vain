export interface OrchestrationTask {
  id: string;
  objective: string;
  dependsOn: string[];
  capabilities: string[];
  toolNames: string[];
  resourceIds: string[];
  acceptance: string[];
}

export type OrchestrationPlan =
  | { kind: 'direct'; tasks: [OrchestrationTask] }
  | { kind: 'delegate'; tasks: OrchestrationTask[] };

export type PlanningDecision = OrchestrationPlan | { kind: 'clarify'; question: string };

export interface PlanConstraints {
  maxTasks: number;
  toolNames: readonly string[];
  resourceIds: readonly string[];
}

export function orchestrationIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(value);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a planning object');
  return value as Record<string, unknown>;
}

function exact(value: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new Error('Unexpected planning fields');
  }
}

function text(value: unknown, max = 8000): string {
  if (typeof value !== 'string' || value.length > max || !value.trim()) throw new Error('Invalid planning text');
  return value;
}

function list(value: unknown, max: number, parse: (value: unknown) => string): string[] {
  if (!Array.isArray(value) || value.length > max) throw new Error('Invalid planning list');
  const parsed = Array.from(value, parse);
  if (new Set(parsed).size !== parsed.length) throw new Error('Duplicate planning list entry');
  return parsed;
}

function identifier(value: unknown): string {
  if (!orchestrationIdentifier(value)) throw new Error('Invalid planning identifier');
  return value;
}

/** Validates the complete DAG before any task can run and returns detached data. */
export function validatePlanningDecision(input: unknown, constraints: PlanConstraints): PlanningDecision {
  const decision = record(input);
  if (decision.kind === 'clarify') {
    exact(decision, ['kind', 'question']);
    return { kind: 'clarify', question: text(decision.question, 2000) };
  }
  exact(decision, ['kind', 'tasks']);
  if (decision.kind !== 'direct' && decision.kind !== 'delegate') throw new Error('Invalid planning kind');
  if (!Array.isArray(decision.tasks) || decision.tasks.length < 1 || decision.tasks.length > constraints.maxTasks) {
    throw new Error('Task count outside orchestration limits');
  }
  const tasks: OrchestrationTask[] = Array.from(decision.tasks, (input: unknown) => {
    const task = record(input);
    exact(task, ['id', 'objective', 'dependsOn', 'capabilities', 'toolNames', 'resourceIds', 'acceptance']);
    const acceptance = list(task.acceptance, 32, value => text(value, 2000));
    if (!acceptance.length) throw new Error('Task requires acceptance criteria');
    const toolNames = list(task.toolNames, 64, identifier);
    const resourceIds = list(task.resourceIds, 64, identifier);
    if (toolNames.some(name => !constraints.toolNames.includes(name))) throw new Error('Task tool outside policy');
    if (resourceIds.some(id => !constraints.resourceIds.includes(id))) throw new Error('Task resource outside scope');
    return {
      id: identifier(task.id),
      objective: text(task.objective),
      dependsOn: list(task.dependsOn, constraints.maxTasks, identifier),
      capabilities: list(task.capabilities, 32, identifier),
      toolNames,
      resourceIds,
      acceptance,
    };
  });
  const byId = new Map(tasks.map(task => [task.id, task]));
  if (byId.size !== tasks.length) throw new Error('Duplicate task ID');
  if (byId.has('orchestration-result')) throw new Error('Reserved task ID');
  const pending = new Set(byId.keys());
  for (const task of tasks) {
    if (task.dependsOn.some(id => !byId.has(id))) throw new Error('Missing task dependency');
  }
  while (pending.size) {
    const before = pending.size;
    for (const task of tasks) {
      if (task.dependsOn.every(id => !pending.has(id))) pending.delete(task.id);
    }
    if (pending.size === before) throw new Error('Cyclic task dependencies');
  }
  if (decision.kind === 'direct') {
    if (tasks.length !== 1) throw new Error('Direct planning requires exactly one task');
    return { kind: 'direct', tasks: [tasks[0]] };
  }
  return { kind: 'delegate', tasks };
}
