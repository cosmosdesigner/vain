/**
 * Vain · Internal types for the host composition root
 */

import type { RunEvent, ToolDefinition as SdkToolDef } from "../sdk/index.js";

// =============================================================================
// EXTENSION MANIFEST (internal representation)
// =============================================================================

export interface ExtensionManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly sdkVersion: number;
  readonly capabilities: ReadonlyArray<ExtensionCapability>;
  readonly description?: string;
}

export type ExtensionCapability =
  | { type: "read"; pathPattern: string }
  | { type: "write"; pathPattern: string }
  | { type: "search"; pathPattern?: string }
  | { type: "run"; commandName: string }
  | { type: "unknown"; kind: string };

// =============================================================================
// TOOL REGISTRY (internal)
// =============================================================================

export interface InternalToolDef extends SdkToolDef {
  readonly capabilityType?: "read" | "write" | "search" | "run";
}

export type RegistryListener = (tools: ReadonlyArray<InternalToolDef>) => void;

// =============================================================================
// SESSION STORE (internal)
// =============================================================================

import type { Disposable } from "../sdk/index.js";

export interface SessionStore {
  /** Append events for a session atomically. */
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
// POLICY DECISION (internal)
// =============================================================================

import type { PolicyDecisionRequest as SdkPolicyDecisionRequest, Decision as SdkDecision } from "../sdk/index.js";

/** Policy decision outcome for capability grants or tool invocations. */
export type Decision = SdkDecision;

/** Requested policy decision for a tool invocation or capability grant. */
export interface PolicyDecisionRequest extends SdkPolicyDecisionRequest {
  // Same fields as SDK version
}

// =============================================================================
// DISPOSABLE (internal - re-export from SDK)
// =============================================================================

export { Disposable };
