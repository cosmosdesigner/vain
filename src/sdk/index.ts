/**
 * Vain · Public SDK for extensions
 * 
 * This is the ONLY contract an extension needs. Add-ons import this package
 * and receive a narrow interface for tool/command registration, capability grants
 * and run event observation. Core types, provider adapters, database handles and
 * UI components are private to the host implementation.
 */

// =============================================================================
// VERSIONED MANIFEST (runtime validation)
// =============================================================================

/** Extension manifest with SDK version compatibility. */
export interface ExtensionManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string; // semver, e.g. "1.0.0"
  readonly sdkVersion: number; // protocol version - current is 1
  readonly capabilities: ReadonlyArray<ExtensionCapability>;
  readonly description?: string;
}

/** Extension capability types declared in manifests. */
export type ExtensionCapability =
  | { type: "read"; pathPattern: string }
  | { type: "write"; pathPattern: string }
  | { type: "search"; pathPattern?: string }
  | { type: "run"; commandName: string }
  | { type: "unknown"; kind: string };

// =============================================================================
// TOOL DEFINITIONS (model prompt input)
// =============================================================================

/** A tool definition that will appear in the model's context. */
export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, any>; // JSON Schema object
  readonly capabilityType?: ExtensionCapability["type"];
}

/** Portable SDK 1 contributions are declared ahead of execution. */
export type PortableContribution = Pick<ToolDefinition, "name" | "description" | "inputSchema">;

/** Literal commands only. Neither model input nor guest code supplies argv. */
export interface PortableProcess {
  readonly contribution: string;
  readonly executable: string;
  readonly args: readonly string[];
  /** Omitted by SDK 1 legacy manifests; these use the same Seatbelt-only policy. */
  readonly requires?: "macos-seatbelt";
  /** One explicitly approved hidden metadata directory under the workspace. */
  readonly metadata?: string;
}

export interface PortableServices {
  readonly processes?: readonly PortableProcess[];
  readonly search?: readonly string[];
  readonly storage?: boolean;
}

export interface PortableManifest extends ExtensionManifest {
  readonly services?: PortableServices;
  readonly entry: string;
  readonly entrySha256: string;
  readonly capabilities: ReadonlyArray<Extract<ExtensionCapability, { type: "read" }>>;
  readonly contributions: {
    readonly tools: ReadonlyArray<PortableContribution>;
    readonly commands: ReadonlyArray<PortableContribution>;
  };
}

export interface PortableReadResult {
  readonly content: string;
  readonly totalLines: number;
  readonly truncated: boolean;
}

export type PortableCapabilityQuery =
  | { readonly type: "read" | "search"; readonly path: string }
  | { readonly type: "process" | "storage-read" | "storage-write" };

/** A script assigns this shape to globalThis.vainAddon. No imports are loaded. */
export interface PortableAddon {
  invoke(name: string, input: Readonly<Record<string, unknown>>, host: {
    /** Informational only: authorization is checked again on every operation. */
    capability?(query: PortableCapabilityQuery): boolean;
    read(path: string): PortableReadResult;
    search(path: string, query: string): { entries: { path: string; line?: number; text?: string }[]; truncated: boolean };
    process(): { ok: boolean; stdout: string; stderr: string; exitCode: number | null; truncated: { stdout: boolean; stderr: boolean } };
    storage: { get(key: string): string | null; set(key: string, value: string): void };
  }): { ok: boolean; code?: string; [key: string]: unknown };
}

// =============================================================================
// MESSAGE SCHEMAS (AJV validation at host boundary)
// =============================================================================

export interface Message {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
  readonly toolName?: string;
  readonly toolCallId?: string;
}

export interface RunEvent {
  readonly id: string;
  readonly type: RunEventType;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly callId?: string;
  readonly data?: RunEventData;
  /** Local counters only; never included in provider context. */
  readonly diagnostics?: TurnDiagnostics;
}

export interface TurnDiagnostics {
  durationMs: number;
  activeMs: number;
  approvalMs: number;
  inferenceMs: number;
  toolMs: number;
  firstOutputMs?: number;
  repeatedInspections: number;
  stagnantRounds: number;
  failures: number;
  recoveries: number;
  compactions: number;
  roundLimit: number;
  callLimit: number;
  phase: "host" | "approval" | "inference" | "tool";
  lastOperation?: "approval" | "inference" | "tool";
  pendingStop?: "tool_call_budget" | "stagnant_inspection";
  rejectedContextTokens?: number;
  rootListingRecoveryAttempted?: boolean;
  usage?: { input: number; output: number; reportedRounds: number };
  context?: {
    total: number; tools: number; instructions: number; history: number;
    budget: number; reserve: number;
    checkpointResults: number; retainedPairs: number; duplicateGroups: number;
    usage?: { input: number; output: number };
  };
}

export type RunEventType =
  | "start"
  | "delta"
  | "tool-call"
  | "approval"
  | "tool-intent"
  | "tool-output"
  | "tool-result"
  | "model-round"
  | "steering"
  | "execution-checkpoint"
  | "compaction"
  | "recovery"
  | "complete"
  | "error";

export interface ExpectedCheck {
  command: string;
  args: string[];
  paths: string[];
}

export interface WorkPlan {
  objective: string;
  constraints: string[];
  checks: ExpectedCheck[];
}

export interface CheckEvidence {
  inputs: { path: string; fingerprint: string; editId?: string }[];
  stable: boolean;
}

export interface WorkSummary {
  state: "unchanged" | "changed_verified" | "changed_unverified" | "blocked_or_interrupted";
  verification: "not_applicable" | "verified" | "unverified";
  files: string[];
  checks: { status: "not_run" | "passed" | "failed" | "cancelled" | "stale" | "unknown" | "unavailable";
    check: ExpectedCheck; callId?: string; code?: string }[];
  unknownEffects: boolean;
  untrackedCommands: boolean;
  nextStep?: string;
}

export type DailyMode = "ask" | "plan" | "code" | "review";

export type RunValue = null | boolean | number | string | RunValue[] | { [key: string]: RunValue };
export interface RunVerification { ok: boolean; evidence?: RunValue; reason?: string }

export type RunEventData =
  | { delta: string }
  | { toolName: string; argumentsRaw: string; index?: number }
  | { result: string; target?: Record<string, unknown>; outputRef?: { id: string; bytes: number }; elapsedMs?: number; checkEvidence?: CheckEvidence }
  | { request: PolicyDecisionRequest & { callId?: string; target: Record<string, unknown> }; decision: Decision }
  | { toolName: string; target: Record<string, unknown>; intent?: Record<string, unknown> }
  | { channel: "stdout" | "stderr"; text: string; outputRef?: { id: string; bytes: number } }
  | { instruction: string; workspace: string; profile: string; provider: string; model: string;
      destination?: string; budget?: Record<string, number>; handoffFrom?: { provider: string; model: string }; route?: string; continuedFrom?: string;
        plan?: WorkPlan; mode?: DailyMode; modeLocalOnly?: true;
        runtime?: { version: 1; resources: Readonly<Record<string, RunValue>>; verifyRequired: boolean } }
  | { round: number }
  | { through: string; summary: string }
  | { target: Record<string, unknown>; resolution: "outcome_unknown" | "skip" | "retry"; retryCallId?: string }
  | { status: "completed" | "blocked" | "failed" | "cancelled"; reason: string; rounds: number; calls: number; work?: WorkSummary; answer?: string }
  | { work: WorkSummary; pauseReason: string }
  | { runtimePause: { status: "blocked" | "cancelled"; reason: string; answer: string; rounds: number; calls: number } }
  | { runtimeResumed: true }
  | { runtimeCandidate: string }
  | { runtimeVerification: RunVerification }
  | { message: string; code?: string };

// =============================================================================
// POLICY DECISION INTERFACE (host-owned)
// =============================================================================

/** Policy decision outcome for capability grants or tool invocations. */
export type Decision = "allow" | "deny" | "pending";

/** Requested policy decision for a tool invocation or capability grant. */
export interface PolicyDecisionRequest {
  readonly sessionId: string;
  readonly turnId: string;
  readonly capabilityType?: ExtensionCapability["type"];
  readonly pathPattern?: string;
  readonly commandName?: string;
  readonly reason?: string;
}

// =============================================================================
// SESSION STORE PORT (host-owned)
// =============================================================================

/** Append events for a session atomically. */
export interface SessionStore {
  appendEvents(
    sessionId: string,
    turnId: string,
    events: ReadonlyArray<RunEvent>
  ): Promise<void>;

  /** Read events by session and turn IDs. */
  readSession(sessionId: string, turnId: string): Promise<ReadonlyArray<RunEvent> | null>;

  /** List sessions that can be resumed. */
  listResumable(): Promise<ReadonlyArray<{ sessionId: string; turnId: string }>>;
}

// =============================================================================
// TOOL REGISTRY (host-owned)
// =============================================================================

export type RegistryListener = (tools: ReadonlyArray<ToolDefinition>) => void;

/** Register tools that will appear in the model prompt. Fails if duplicate names. */
export interface ToolRegistry {
  /** Register a tool. Fails if the name is already registered. */
  register(tools: ReadonlyArray<ToolDefinition>): Promise<void>;

  /** Get all registered tools, or subscribe to registry updates. */
  onReady(listener: RegistryListener): Disposable;
}

// =============================================================================
// EXTENSION HOST INTERFACE (host-owned)
// =============================================================================

/** Activate an extension by manifest ID and return the extension instance. */
export interface ExtensionHost {
  /** Activate an extension by manifest and return its services. */
  activateExtension(
    manifest: ExtensionManifest
  ): Promise<readonly [ExtensionHostServices]>;

  /** Deactivate all extensions before shutdown. */
  deactivateExtensions(): Promise<void>;

  /** Get the tool registry for extension registration. */
  getToolRegistry(): ToolRegistry;

  /** Observe policy decisions for capability grants and tool invocations. */
  onPolicyDecision(listener: (request: PolicyDecisionRequest) => Decision): Disposable;

  /** Subscribe to run events from the active model turn. */
  onRunEvents(listener: (events: AsyncIterable<RunEvent>) => void): Disposable;
}

/** Services provided by an activated extension to the host. */
export interface ExtensionHostServices {
  readonly host: ExtensionHost;
  
  /** Register tools that will appear in the model prompt. */
  registerTools(tools: ReadonlyArray<ToolDefinition>): Promise<void>;

  /** Observe policy decisions for this extension. */
  onPolicyDecision(listener: (request: PolicyDecisionRequest) => Decision): Disposable;
}

// =============================================================================
// DISPOSABLE (for subscription cleanup)
// =============================================================================

/** An object with a dispose method for cleanup. */
export interface Disposable {
  readonly dispose: () => void | Promise<void>;
}

// =============================================================================
// POLICY (re-export)
// =============================================================================

export type { ExtensionPolicy } from "./policy.js";
export {
  validateManifest,
  validateTool,
  validateMessage,
  validateRunEvent,
  validatePolicyDecisionRequest,
  assertValid,
} from "./validation.js";
export * from "./inspection.js";
