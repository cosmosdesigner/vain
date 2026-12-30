/** Declarative agents; none of these records grants authority to execute an effect. */
export interface AgentDefinition {
  id: string;
  version: number;
  instructions: string;
  capabilities: readonly string[];
  tools: readonly string[];
  model: AgentModelRequirements;
  budget: AgentBudget;
}

/** Identity and the initial version are assigned by the factory, not by the model. */
export type AgentProposal = Omit<AgentDefinition, "id" | "version">;

export interface AgentBudget {
  modelRounds: number;
  toolCalls: number;
  timeoutMs: number;
}

export interface AgentDestination {
  provider: string;
  destination: string;
}

export interface AgentModelRequirements {
  pin?: string;
  capabilities?: readonly string[];
  destinations?: readonly AgentDestination[];
}

/** Host-supplied measurements, scoped to this exact candidate and capability. */
export interface AgentModelEvidence {
  capability: string;
  successes: number;
  attempts: number;
}

export interface AgentModelCandidate extends AgentDestination {
  /** Unique route key, including model identity and deployment. */
  id: string;
  model: string;
  remote: boolean;
  available: boolean;
  protocolCompatible: boolean;
  contextWindow: number;
  capabilities: readonly string[];
  evidence?: readonly AgentModelEvidence[];
}

export interface AgentModelRequest {
  candidates: readonly AgentModelCandidate[];
  /** Allowlist, not proof of consent for outbound context. */
  destinations: readonly AgentDestination[];
  /** Explicit host consent for this request, not stored or inherited. */
  outboundConsent?: readonly AgentDestination[];
  localOnly?: boolean;
  pin?: string;
  /** On retry, constrain selection to the already chosen provider and destination. */
  lockedDestination?: AgentDestination;
  requirements?: AgentModelRequirements;
  capabilities?: readonly string[];
  /** Estimated input plus reserved output for the whole turn. */
  contextTokens: number;
}

export type AgentModelSelection =
  | { status: "selected"; candidate: AgentModelCandidate; reason: string; rejected: readonly AgentModelRejection[] }
  | { status: "blocked"; reason: string; rejected: readonly AgentModelRejection[] };

export interface AgentModelRejection { id: string; reason: string }

export type AgentFactoryMode = "disabled" | "approval-required" | "automatic";

/** Trusted task policy, already restricted by consumer authority and remaining budget. */
export interface AgentPolicy {
  tools: readonly string[];
  budget: AgentBudget;
  maxAgents: number;
  factoryMode: AgentFactoryMode;
}

export interface AgentInstance {
  readonly id: string;
  readonly definition: AgentDefinition;
  readonly selection: Extract<AgentModelSelection, { status: "selected" }>;
  /** Fresh, instance-owned context; neither persisted nor copied from earlier work. */
  readonly context: Record<string, unknown>;
}

/** Immutable execution snapshot. Outcome/turn journaling belongs to the caller. */
export interface AgentExecution {
  id: string;
  instanceId: string;
  definition: AgentDefinition;
  selection: AgentInstance["selection"];
}

export interface AgentResolveRequest {
  /** One host-assigned ID per orchestration; used to enforce the allocation limit. */
  runId: string;
  policy: AgentPolicy;
  model: Omit<AgentModelRequest, "requirements">;
  /** Optional whole-turn estimate including the instructions of this particular definition. */
  contextTokensForDefinition?: (definition: AgentDefinition) => number;
  capabilities?: readonly string[];
  /** An explicit request never falls back to another definition. Omit to find or create. */
  definitionId?: string;
  /** Untrusted AgentProposal, consulted only when no registered agent is eligible. */
  proposal?: unknown;
  /** Optional task key for binding a pending proposal to one task within a run. */
  proposalKey?: string;
  /** In approval-required mode, decides on the exact proposal, not on outbound/tool consent.
   * Without a callback, the factory returns a stable definition snapshot and does not allocate.
   * Automatic creation is temporary; the host may explicitly register the resulting definition.
   */
  approveCreation?: (definition: AgentDefinition) =>
    AgentCreationDecision | Promise<AgentCreationDecision>;
}

export type AgentCreationDecision = { approve: false } | { approve: true; persist?: boolean };

export type AgentResolution =
  | { status: "ready"; source: "registered" | "created"; instance: AgentInstance }
  | { status: "approval-required"; definition: AgentDefinition }
  | { status: "blocked"; reason: string };

export interface AgentRegistryOptions {
  consumerId: string;
  /** Omit for an in-memory registry. SQLite must reside in a trusted directory. */
  databasePath?: string;
}

export interface AgentRegistry {
  /** Immutable host identity; consumers must only bind their own registry. */
  readonly consumerId: string;
  register(definition: AgentDefinition): AgentDefinition;
  list(): readonly AgentDefinition[];
  get(id: string, version?: number): AgentDefinition | undefined;
  /** Hide the definition from new work; versioned snapshots remain available. */
  retire(id: string): boolean;
  resolve(request: AgentResolveRequest): Promise<AgentResolution>;
  startExecution(instance: AgentInstance): AgentExecution;
  getExecution(id: string): AgentExecution | undefined;
  close(): void;
}

export { createRegistry } from "./agents-registry.js";
export { selectAgentModel } from "./agents-model.js";
