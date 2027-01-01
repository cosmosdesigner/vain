/** Experimental, versioned host API. Use @vain/sdk for add-ons. */
export { createEngine } from "./engine.js";
export { createSqliteEngineJournal } from "./sqlite-engine-journal.js";
export type {
  Engine, EngineApproval, EngineArguments, EngineBudget, EngineDecision, EngineEffect, EngineEvent, EngineHooks,
  EngineIdentity, EngineJournal, EngineMessage, EngineModel, EngineModelRequest, EngineOptions, EngineResources,
  EngineResult, EngineResumeInput, EngineRun, EngineRunInput, EngineTool, EngineToolDefinition, EngineUnknownEffect,
  EngineValue, EngineVerification, EngineVerificationRequest,
} from "./engine.js";

export { createRegistry, selectAgentModel } from "./agents.js";
export type {
  AgentBudget, AgentCreationDecision, AgentDefinition, AgentDestination, AgentExecution, AgentFactoryMode,
  AgentInstance, AgentModelCandidate, AgentModelEvidence, AgentModelRejection, AgentModelRequest,
  AgentModelRequirements, AgentModelSelection, AgentPolicy, AgentProposal, AgentRegistry, AgentRegistryOptions,
  AgentResolution, AgentResolveRequest,
} from "./agents.js";

export { createOrchestrator } from "./orchestrator.js";
export type {
  OrchestrationApproval, OrchestrationAttempt, OrchestrationEvent, OrchestrationEvidence, OrchestrationLimits,
  OrchestrationPolicy, OrchestrationResult, OrchestrationResumeInput, OrchestrationRun, OrchestrationRunInput,
  OrchestrationScope, OrchestrationSnapshot, OrchestrationStatus, OrchestrationTaskState, Orchestrator,
  OrchestratorOptions,
} from "./orchestration-types.js";
export type { OrchestrationPlan, OrchestrationTask, PlanningDecision } from "./orchestration-plan.js";
export { summarizeOrchestration } from "./orchestration-metrics.js";
export type { OrchestrationMetrics } from "./orchestration-metrics.js";
export {
  createFileOrchestrationJournal, createMemoryOrchestrationJournal, createSqliteOrchestrationJournal, JournalConflictError,
} from "./orchestration-journal.js";
export type { JournalEntry, JournalKey, OrchestrationJournal } from "./orchestration-journal.js";
export { createEngineTelemetryObserver } from "./telemetry.js";
export type { EngineTelemetryAddEvent } from "./telemetry.js";
