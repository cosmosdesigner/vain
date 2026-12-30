import { createHash } from 'node:crypto';
import type { EngineResources, EngineTool, EngineToolDefinition, EngineValue } from './engine.js';
import { orchestrationIdentifier } from './orchestration-plan.js';
import type { Operation, OrchestrationLimits, OrchestrationResult, OrchestrationScope, OrchestrationSnapshot } from './orchestration-types.js';

export const DEFAULT_LIMITS: OrchestrationLimits = {
  maxTasks: 12, maxAgents: 8, model: 32, tool: 48, verification: 16,
  timeoutMs: 180_000, corrections: 1, replans: 1,
};

export function validLimits(input: Partial<OrchestrationLimits> = {}): OrchestrationLimits {
  const limits = { ...DEFAULT_LIMITS, ...input };
  for (const [key, value] of Object.entries(limits)) {
    if (!Object.hasOwn(DEFAULT_LIMITS, key) || !Number.isSafeInteger(value) || value < 0 ||
      value > (key === 'timeoutMs' ? 2_147_483_647 : 1000) ||
      ((key === 'maxTasks' || key === 'timeoutMs') && value === 0)) throw new Error(`Invalid orchestration limit: ${key}`);
  }
  return limits;
}

export function intersection(original: OrchestrationLimits, current: OrchestrationLimits): OrchestrationLimits {
  return Object.fromEntries(Object.keys(DEFAULT_LIMITS).map(key => {
    const name = key as keyof OrchestrationLimits;
    return [name, Math.min(original[name], current[name])];
  })) as unknown as OrchestrationLimits;
}

export function safeScope(input: OrchestrationScope) {
  const tools = new Map<string, EngineTool>();
  for (const tool of input.tools ?? []) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(tool.name) || tools.has(tool.name) || !['read', 'write', 'external'].includes(tool.effect)) {
      throw new Error('Invalid orchestration tool scope');
    }
    const { execute, ...definition } = tool;
    tools.set(tool.name, { ...structuredClone(definition), execute });
  }
  const resources = structuredClone(input.resources ?? {});
  if (Object.keys(resources).some(id => !orchestrationIdentifier(id) || id === 'dependencyEvidence')) {
    throw new Error('Invalid or reserved resource ID');
  }
  return { tools, resources };
}

export function publicSnapshot(state: OrchestrationSnapshot): OrchestrationResult {
  const { worker: _worker, turns: _turns, structuredPending: _structuredPending, ...result } = state;
  const approvalDecided = result.approval && result.approvalDecisions.some(item => item.approval.id === result.approval?.id);
  if (approvalDecided) delete result.approval;
  return structuredClone(result);
}

export function modelTool({ name, description, inputSchema, permissions, effect, revision }: EngineTool): EngineToolDefinition {
  return { name, description, inputSchema, permissions, effect, ...(revision === undefined ? {} : { revision }) };
}

export function scopeDigest(tools: readonly EngineTool[], resources: EngineResources): string {
  return createHash('sha256').update(JSON.stringify([tools.map(modelTool), resources])).digest('hex');
}

export function contextEstimate(input: unknown, estimator?: (value: EngineValue) => number): number {
  return estimator ? estimator(input as EngineValue) : Buffer.byteLength(JSON.stringify(input)) + 1024;
}

export function asText(input: unknown, field: string, limit: number): string {
  if (typeof input !== 'string' || !input.trim() || input.length > limit) throw new Error(`Invalid ${field}`);
  return input;
}

export class OrchestrationStop extends Error {
  constructor(readonly status: 'partial' | 'blocked' | 'failed' | 'cancelled', message: string) { super(message); }
}

export function budgetReason(operation: Operation): string {
  return `Global ${operation} budget exhausted`;
}
