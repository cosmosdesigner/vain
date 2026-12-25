/**
 * Vain · Composition root wiring extensions together with internal adapters
 */

import type {
  ExtensionManifest, ToolDefinition as SdkToolDef, RunEvent, 
  ToolRegistry as SdkToolRegistry, SessionStore as SdkSessionStore,
  PolicyDecisionRequest, Decision, ExtensionHost, RegistryListener,
  Disposable, ExtensionHostServices
} from "../sdk/index.js";
import type { ExtensionPolicy } from "../sdk/policy.js";

import type { StreamProvider } from "../providers/internal-types.js";

// =============================================================================
// EXTENSION HOST IMPLEMENTATION
// =============================================================================

/** Implement the ExtensionHost composition root. */
export class HostComposition implements ExtensionHost {
  private policyListeners: Array<(request: PolicyDecisionRequest) => Decision> = [];
  private registry: SdkToolRegistry = new InMemoryToolRegistry();

  constructor(private providers: ReadonlyArray<StreamProvider>, private policy: ExtensionPolicy, private sessionStore: SdkSessionStore = new InMemorySessionStore()) {}

  async activateExtension(manifest: ExtensionManifest): Promise<[ExtensionHostServices]> {
    if (manifest.sdkVersion !== 1) {
      throw new Error(`Unsupported SDK version ${manifest.sdkVersion}`);
    }
    
    const services: ExtensionHostServices = {
      host: {
        activateExtension: this.activateExtension.bind(this),
        deactivateExtensions: this.deactivateExtensions.bind(this),
        getToolRegistry: () => this.registry,
        onPolicyDecision: this.onPolicyDecision.bind(this),
        onRunEvents: this.onRunEvents.bind(this),
      },
      registerTools: async (tools) => {
        await this.registry.register(tools);
      },
      onPolicyDecision: this.onPolicyDecision.bind(this),
    };

    return [services];
  }

  deactivateExtensions(): Promise<void> {
    return Promise.resolve();
  }

  getToolRegistry(): SdkToolRegistry {
    return this.registry;
  }

  onPolicyDecision(listener: (request: PolicyDecisionRequest) => Decision): Disposable {
    this.policyListeners.push(listener);
    return { dispose: () => { const idx = this.policyListeners.indexOf(listener); if (idx >= 0) this.policyListeners.splice(idx, 1); } };
  }

  onRunEvents(listener: (events: AsyncIterable<RunEvent>) => void): Disposable {
    // Placeholder - in real implementation would stream from the active model turn
    const events: RunEvent[] = [];
    
    let cancelled = false;
    
    const asyncIter: AsyncIterable<RunEvent> = {
      [Symbol.asyncIterator]: (): AsyncIterator<RunEvent, any, any> => ({
        next: (): Promise<IteratorResult<RunEvent, any>> => 
          cancelled ? Promise.resolve({ done: true, value: undefined }) : Promise.resolve({ value: events[0]!, done: false }),
        return: (): Promise<IteratorResult<RunEvent, any>> => Promise.resolve({ value: undefined, done: true }),
      }),
    };

    listener(asyncIter);
    
    return { dispose: () => { cancelled = true; } };
  }

  private evaluatePolicy(request: PolicyDecisionRequest): Decision {
    if (this.policyListeners.length === 0) return "pending";
    const decisions = this.policyListeners.map((fn) => fn(request));
    return decisions.every((d) => d === "allow") ? "allow" : "deny";
  }
}

// =============================================================================
// IN-MEMORY TOOL REGISTRY
// =============================================================================

export class InMemoryToolRegistry implements SdkToolRegistry {
  private tools: Map<string, SdkToolDef> = new Map();
  private listeners: Set<RegistryListener> = new Set();

  async register(tools: readonly SdkToolDef[]): Promise<void> {
    const names = new Set<string>();
    for (const tool of tools) {
      if (this.tools.has(tool.name) || names.has(tool.name)) {
        throw new Error(`Tool "${tool.name}" is already registered`);
      }
      names.add(tool.name);
    }
    for (const tool of tools) {
      this.tools.set(tool.name, tool);
    }
    const snapshot = Array.from(this.tools.values());
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  onReady(listener: RegistryListener): Disposable {
    this.listeners.add(listener);
    listener(Array.from(this.tools.values()));
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  }

  getTools(): ReadonlyArray<SdkToolDef> {
    return Array.from(this.tools.values());
  }
}

// =============================================================================
// IN-MEMORY SESSION STORE
// =============================================================================

export class InMemorySessionStore implements SdkSessionStore {
  private sessions: Map<string, Map<string, RunEvent[]>> = new Map();

  async appendEvents(sessionId: string, turnId: string, events: ReadonlyArray<RunEvent>): Promise<void> {
    let turnMap = this.sessions.get(sessionId);
    if (!turnMap) {
      turnMap = new Map();
      this.sessions.set(sessionId, turnMap);
    }
    const currentEvents = turnMap.get(turnId) ?? [];
    currentEvents.push(...structuredClone(events));
    turnMap.set(turnId, currentEvents);
  }

  async readSession(sessionId: string, turnId: string): Promise<RunEvent[] | null> {
    const turnMap = this.sessions.get(sessionId);
    if (!turnMap) return null;
    const events = turnMap.get(turnId);
    return events
      ? structuredClone(events)
      : null;
  }

  async listResumable(): Promise<{ sessionId: string; turnId: string }[]> {
    const resumable: { sessionId: string; turnId: string }[] = [];
    for (const [sessionId, turnMap] of this.sessions.entries()) {
      for (const [turnId] of turnMap.entries()) {
        resumable.push({ sessionId, turnId });
      }
    }
    return resumable;
  }
}
