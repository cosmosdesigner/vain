import type { RunEvent, RunValue, RunVerification } from "../sdk/index.js";
import type { TurnBudget } from "../core/coding-turn.js";
import { createEngineImplementation } from "./engine-implementation.js";

export type EngineValue = RunValue;
export type EngineArguments = Record<string, EngineValue>;
export type EngineResources = Readonly<Record<string, EngineValue>>;
export type EngineDecision = "allow" | "deny" | "pending";
export type EngineEffect = "read" | "write" | "external";
export type EngineBudget = Pick<TurnBudget, "modelRounds" | "toolCalls" | "timeoutMs" | "maxActiveMs" |
  "providerIdleMs" | "toolTimeoutMs" | "repeatFailures">;
export type EngineEvent = RunEvent;
type Awaitable<T> = T | Promise<T>;

export interface EngineIdentity { sessionId: string; turnId: string }

export interface EngineToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  permissions: readonly string[];
  effect: EngineEffect;
  /** Change when the implementation or its effect semantics change. */
  revision?: string;
}

export interface EngineTool extends EngineToolDefinition {
  /** Trusted implementation. Effectful failures are uncertain unless explicitly marked `outcome: "known"`. */
  execute(input: Readonly<EngineArguments>, context: EngineIdentity & {
    callId: string; resources: EngineResources; signal: AbortSignal;
  }): Awaitable<EngineArguments & { ok: boolean; code?: string; outcome?: "known" | "unknown" }>;
}

export interface EngineModelRequest extends EngineIdentity {
  objective: string;
  resources: EngineResources;
  tools: readonly EngineToolDefinition[];
  messages: readonly EngineMessage[];
  signal: AbortSignal;
}

export type EngineMessage =
  | { role: "system" | "user"; text: string }
  | { role: "assistant"; text: string; calls?: readonly { name: string; input: EngineArguments; callId: string }[] }
  | { role: "tool"; name: string; callId: string; result: EngineValue };

export type EngineModel = (request: EngineModelRequest) => Awaitable<{
  text?: string;
  calls?: readonly { name: string; input: EngineArguments }[];
  usage?: { input: number; output: number };
}>;

export interface EngineApproval extends EngineIdentity {
  callId: string;
  tool: string;
  input: Readonly<EngineArguments>;
  permissions: readonly string[];
  effect: EngineEffect;
  /** Identifies the exact pending request. Use it when resuming with a decision. */
  id: string;
}

export interface EngineUnknownEffect extends EngineIdentity {
  callId: string;
  tool: string;
  input: Readonly<EngineArguments>;
  effect: Exclude<EngineEffect, "read">;
}

export type EngineVerification = RunVerification;
export interface EngineVerificationRequest extends EngineIdentity {
  objective: string;
  resources: EngineResources;
  answer: string;
  events: readonly EngineEvent[];
  signal: AbortSignal;
}

export interface EngineJournal {
  /** Persist an ordered batch atomically, before returning. */
  appendEvents(sessionId: string, turnId: string, events: readonly EngineEvent[]): Promise<void>;
  readSession(sessionId: string, turnId: string): Promise<readonly EngineEvent[] | null>;
  /** Optional cross-instance writer lock; otherwise the host must ensure one driver per turn. */
  withTurn?<T>(identity: EngineIdentity, operation: () => Promise<T>): Promise<T>;
}

export interface EngineHooks {
  /** Reserve one global operation before it starts. False blocks execution; reservations are not refunded. */
  reserve?(request: EngineIdentity & { kind: "model" | "tool" | "verification"; callId?: string; signal: AbortSignal }): Awaitable<boolean>;
  /** Observe committed journal events. Use the journal itself for durable integration. */
  onEvent?(event: EngineEvent): void;
}

export interface EngineOptions {
  /** Trusted callback; the host controls any outbound disclosure of supplied resources. */
  model: EngineModel;
  tools?: readonly EngineTool[];
  /** Evaluated against current host policy. Defaults to allow unprivileged reads and require approval otherwise. */
  policy?(request: EngineApproval): EngineDecision;
  approve?(request: EngineApproval, signal: AbortSignal): Awaitable<EngineDecision>;
  /** Read-only independent check, safe to repeat if interrupted before its result is committed. */
  verify?(request: EngineVerificationRequest): Awaitable<EngineVerification>;
  /** Defaults to process-local memory. A durable journal contains task inputs and outputs. */
  journal?: EngineJournal;
  hooks?: EngineHooks;
  budget?: Partial<EngineBudget>;
}

export interface EngineRunInput {
  objective: string;
  resources?: EngineResources;
  sessionId?: string;
  turnId?: string;
  signal?: AbortSignal;
  onEvent?(event: EngineEvent): void;
  budget?: Partial<EngineBudget>;
}

export interface EngineResumeInput extends EngineIdentity {
  signal?: AbortSignal;
  onEvent?(event: EngineEvent): void;
  approval?: { id: string; decision: "allow" | "deny" };
  /** Acknowledge and skip one unknown effect. Further writes/external effects are disabled for this turn. */
  acknowledgeUnknownEffect?: string;
}

export interface EngineResult extends EngineIdentity {
  status: "completed" | "blocked" | "failed" | "cancelled";
  reason: string;
  answer: string;
  rounds: number;
  calls: number;
  usage?: { input: number; output: number; reportedRounds: number };
  verification?: EngineVerification;
  approval?: EngineApproval;
  unknownEffect?: EngineUnknownEffect;
  resumable: boolean;
}

export interface EngineRun extends EngineIdentity {
  /** Rejects on invalid requests or journal failures; recover from the last committed events. */
  result: Promise<EngineResult>;
  /** Stops the loop and signals callbacks; it cannot roll back or forcibly stop host code. */
  cancel(): void;
}

export interface Engine {
  run(input: EngineRunInput): EngineRun;
  resume(input: EngineResumeInput): EngineRun;
  /** Returns the latest settled result, or null if not found or interrupted before settlement. */
  result(identity: EngineIdentity): Promise<EngineResult | null>;
}

/** Experimental headless runtime. No TTY, provider protocol or workspace is required. */
export function createEngine(options: EngineOptions): Engine {
  return createEngineImplementation(options);
}
