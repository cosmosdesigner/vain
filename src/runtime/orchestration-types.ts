import type {
  AgentDefinition, AgentExecution, AgentFactoryMode, AgentModelCandidate, AgentModelRequest, AgentRegistry,
} from './agents.js';
import type {
  Engine, EngineApproval, EngineEvent, EngineModel, EngineOptions, EngineResources, EngineResult,
  EngineTool, EngineUnknownEffect, EngineValue, EngineVerification, EngineVerificationRequest,
} from './engine.js';
import type { OrchestrationJournal } from './orchestration-journal.js';
import type { OrchestrationPlan, OrchestrationTask } from './orchestration-plan.js';

export type OrchestrationStatus = 'planning' | 'running' | 'clarification' | 'completed' | 'partial' | 'blocked' | 'failed' | 'cancelled';
export type Operation = 'model' | 'tool' | 'verification';

export interface OrchestrationLimits {
  maxTasks: number;
  maxAgents: number;
  model: number;
  tool: number;
  verification: number;
  timeoutMs: number;
  corrections: number;
  replans: number;
}

export interface OrchestrationPolicy {
  factoryMode?: AgentFactoryMode;
  /** Resolve again on each entry; consent is not included in the durable request. */
  routing: Pick<AgentModelRequest, 'candidates' | 'destinations' | 'outboundConsent' | 'localOnly' | 'pin'>;
  /** Trusted whole-request estimator; include output reservation and transport overhead. */
  contextTokens?(input: EngineValue): number;
  toolPolicy?: EngineOptions['policy'];
}

export interface OrchestrationEvidence {
  taskId: string;
  turnId: string;
  value: EngineValue;
}

export type OrchestrationApproval =
  | { kind: 'agent'; id: string; taskId: string; definition: AgentDefinition }
  | { kind: 'tool'; id: string; taskId: string; request: EngineApproval };

export interface OrchestrationEvent {
  sequence: number;
  at: number;
  type: 'status' | 'plan' | 'task' | 'route' | 'approval' | 'turn';
  status?: OrchestrationStatus;
  taskId?: string;
  reason?: string;
  turnId?: string;
  engineType?: EngineEvent['type'];
}

export interface OrchestrationTaskState {
  status: 'pending' | 'running' | 'blocked' | 'completed' | 'failed';
  attempts: OrchestrationAttempt[];
  evidence?: OrchestrationEvidence;
  reason?: string;
  agent?: AgentExecution;
  agentSource?: 'registered' | 'created';
  agentUsed?: { model: number; tool: number };
  proposal?: unknown;
}

export interface OrchestrationAttempt {
  turnId: string;
  route: AgentModelCandidate;
  routeReason: string;
  scopeDigest: string;
  budget: NonNullable<EngineOptions['budget']>;
  result?: EngineResult;
}

export interface OrchestrationSnapshot {
  version: 1;
  consumerId: string;
  runId: string;
  objective: string;
  acceptance: string[];
  mode: 'direct' | 'model';
  createdAt: number;
  limits: OrchestrationLimits;
  used: Record<Operation, number>;
  allocatedAgents: number;
  replans: number;
  corrections: number;
  status: OrchestrationStatus;
  reason: string;
  worker?: string;
  /** All active task IDs in a read wave; activeTaskId remains the primary task for serial consumers. */
  activeTaskIds?: string[];
  activeTaskId?: string;
  plan?: OrchestrationPlan;
  pendingReplan: boolean;
  tasks: Record<string, OrchestrationTaskState>;
  superseded: { plan: OrchestrationPlan; tasks: Record<string, OrchestrationTaskState> }[];
  clarification?: string;
  clarifications: { question: string; answer: string }[];
  approval?: OrchestrationApproval;
  approvalDecisions: { approval: OrchestrationApproval; decision: 'allow' | 'deny'; persist?: boolean }[];
  unknownEffect?: EngineUnknownEffect;
  finalEvidence?: EngineValue;
  finalVerificationId?: string;
  structuredUsage: { turnId: string; input: number; output: number }[];
  structuredPending?: { stage: string; candidate: AgentModelCandidate };
  events: OrchestrationEvent[];
  turns: Record<string, EngineEvent[]>;
}

/** Snapshot without private engine transcripts or worker coordination data. */
export type OrchestrationResult = Omit<OrchestrationSnapshot, 'worker' | 'turns' | 'structuredPending'>;

export interface OrchestratorOptions {
  consumerId: string;
  routing: OrchestrationPolicy['routing'];
  /** Bind the exact selected model/transport; must not implement silent fallback. */
  modelFor(candidate: AgentModelCandidate): EngineModel;
  registry?: AgentRegistry;
  journal?: OrchestrationJournal<OrchestrationSnapshot>;
  limits?: Partial<OrchestrationLimits>;
  factoryMode?: AgentFactoryMode;
  /**
   * Opt in to 2–16 concurrent independent reads; 1 (default) is sequential.
   * Only unprivileged read tools under the default tool policy overlap. Model calls remain serial.
   * Tasks after the wave leader must have an eligible registered or already allocated agent.
   * The host must provide reentrant, read-only callbacks. The wave drains outstanding callbacks
   * before starting further work. Global cancellation or deadline may abandon this drain after all
   * turn drivers settle; late read or verifier results are ignored.
   */
  maxConcurrentReadTasks?: number;
  contextTokens?: OrchestrationPolicy['contextTokens'];
  toolPolicy?: EngineOptions['policy'];
  /**
   * Independently verify each task's raw answer and recorded events. With model planning
   * (even if it selects a direct plan), also verify the original objective and acceptance:
   * task.id is `orchestration-result`, answer is a JSON array of { taskId, answer, evidence },
   * and events is empty. Explicit mode `direct` already verifies the original acceptance
   * in its single turn and has no separate consolidation check.
   */
  verify(request: EngineVerificationRequest & { task: OrchestrationTask }): EngineVerification | Promise<EngineVerification>;
  /** Trusted direct-mode TUI adapter. Must honour scopes, journal, reservations, policy and verification. */
  createDirectExecutor?(options: EngineOptions): Pick<Engine, 'run' | 'resume'>;
}

export interface OrchestrationScope {
  /** Supply only current host-authorised tools/resources on EVERY run or resume; omitted means empty. */
  tools?: readonly EngineTool[];
  resources?: EngineResources;
  signal?: AbortSignal;
  onEvent?(event: OrchestrationEvent): void;
}

export interface OrchestrationRunInput extends OrchestrationScope {
  runId?: string;
  objective: string;
  acceptance: readonly string[];
  /** Direct avoids a planning inference and does not create an agent. */
  mode?: 'direct' | 'model';
}

export interface OrchestrationResumeInput extends OrchestrationScope {
  runId: string;
  clarification?: string;
  approval?: { id: string; decision: 'allow' | 'deny'; persistAgent?: boolean };
  /** Explicit crash recovery only after the previous host worker is known stopped. */
  recoverInterrupted?: boolean;
}

export interface OrchestrationRun {
  runId: string;
  result: Promise<OrchestrationResult>;
  cancel(): void;
}

export interface Orchestrator {
  run(input: OrchestrationRunInput): OrchestrationRun;
  resume(input: OrchestrationResumeInput): OrchestrationRun;
  status(runId: string): Promise<OrchestrationResult | undefined>;
  close(): void;
}
