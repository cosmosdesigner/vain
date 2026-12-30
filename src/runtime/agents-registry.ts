import { createHash, randomUUID } from "node:crypto";
import type {
  AgentDefinition, AgentExecution, AgentInstance, AgentModelRequest, AgentRegistry, AgentRegistryOptions,
  AgentResolution, AgentResolveRequest,
} from "./agents.js";
import { selectAgentModel } from "./agents-model.js";
import { createAgentStore } from "./agents-store.js";
import { agentDefinition, agentKey, agentPolicy, agentProposal, agentTexts } from "./agents-validation.js";

/** Freeze JSON snapshots, not the instance's private context. */
function freezeSnapshot<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const field of Object.values(value)) freezeSnapshot(field);
    Object.freeze(value);
  }
  return value;
}

type Eligible = { definition: AgentDefinition; selection: AgentInstance["selection"] };

export function createRegistry(options: AgentRegistryOptions): AgentRegistry {
  const consumerId = agentKey(options.consumerId, "consumer ID");
  const store = createAgentStore(consumerId, options.databasePath);
  const issued = new WeakMap<AgentInstance, { started: boolean }>();
  let closed = false;
  const requireOpen = () => { if (closed) throw new Error("Agent registry is closed"); };
  const blocked = (reason: string): AgentResolution => ({ status: "blocked", reason });

  function allocate(runId: string, limit: number, eligible: Eligible, source: "registered" | "created", persist = false): AgentResolution {
    requireOpen();
    if (!store.allocate(runId, limit, persist ? eligible.definition : undefined)) return blocked("Agent limit reached");
    const instance: AgentInstance = Object.freeze({
      id: randomUUID(),
      definition: freezeSnapshot(eligible.definition),
      selection: freezeSnapshot(eligible.selection),
      context: Object.create(null) as Record<string, unknown>,
    });
    issued.set(instance, { started: false });
    return { status: "ready", source, instance };
  }

  async function resolve(request: AgentResolveRequest): Promise<AgentResolution> {
    requireOpen();
    const { approveCreation } = request;
    let runId: string, policy: ReturnType<typeof agentPolicy>, capabilities: readonly string[];
    let definitionId: string | undefined, proposalKey: string | undefined;
    try {
      runId = agentKey(request.runId, "run ID");
      policy = agentPolicy(request.policy);
      capabilities = request.capabilities === undefined ? [] : agentTexts(request.capabilities, "task capabilities");
      definitionId = request.definitionId === undefined ? undefined : agentKey(request.definitionId, "requested agent ID");
      proposalKey = request.proposalKey === undefined ? undefined : agentKey(request.proposalKey, "proposal key");
    } catch (error) {
      return blocked(error instanceof Error ? error.message : "Invalid agent request");
    }
    if (store.allocated(runId) >= policy.maxAgents) return blocked("Agent limit reached");

    function check(definition: AgentDefinition): Eligible | string {
      const missing = capabilities.filter((capability) => !definition.capabilities.includes(capability));
      if (missing.length) return `Agent lacks capabilities: ${missing.join(", ")}`;
      const denied = definition.tools.filter((tool) => !policy.tools.includes(tool));
      if (denied.length) return `Unknown or forbidden agent tools: ${denied.join(", ")}`;
      for (const name of ["modelRounds", "toolCalls", "timeoutMs"] as const) {
        if (definition.budget[name] > policy.budget[name]) return `Agent budget exceeds task limit: ${name}`;
      }
      const model: AgentModelRequest = {
        ...request.model,
        requirements: definition.model,
        contextTokens: request.contextTokensForDefinition ?
          request.contextTokensForDefinition(freezeSnapshot(definition)) : request.model.contextTokens,
      };
      if (definition.model.destinations?.some((target) =>
        !model.destinations?.some((allowed) =>
          allowed?.provider === target.provider && allowed?.destination === target.destination))) {
        return "Agent requested a forbidden model destination";
      }
      const selection = selectAgentModel(model);
      return selection.status === "selected" ? { definition, selection } : selection.reason;
    }

    if (definitionId !== undefined) {
      const definition = store.get(definitionId);
      if (!definition) return blocked(`No active agent definition: ${definitionId}`);
      const eligible = check(definition);
      return typeof eligible === "string" ? blocked(eligible) : allocate(runId, policy.maxAgents, eligible, "registered");
    }

    for (const definition of store.list()) {
      const eligible = check(definition);
      if (typeof eligible !== "string") return allocate(runId, policy.maxAgents, eligible, "registered");
    }
    if (policy.factoryMode === "disabled") return blocked("No eligible registered agent; factory disabled");
    if (request.proposal === undefined) return blocked("No eligible registered agent; a structured proposal is required");

    let definition: AgentDefinition;
    try {
      const body = agentProposal(request.proposal);
      const id = policy.factoryMode === "approval-required" ? `dynamic-${createHash("sha256")
        .update(JSON.stringify([consumerId, runId, proposalKey, body])).digest("hex")}` : randomUUID();
      definition = { id, version: 1, ...body };
    } catch (error) { return blocked(error instanceof Error ? error.message : "Invalid agent proposal"); }
    const eligible = check(definition);
    if (typeof eligible === "string") return blocked(eligible);
    if (policy.factoryMode === "automatic") return allocate(runId, policy.maxAgents, eligible, "created");
    const snapshot = freezeSnapshot(definition);
    if (!approveCreation) return { status: "approval-required", definition: snapshot };
    const decision = await approveCreation(snapshot);
    if (decision?.approve !== true) return blocked("Agent creation was not approved");
    try { policy = agentPolicy(request.policy); }
    catch (error) { return blocked(error instanceof Error ? error.message : "Invalid agent policy"); }
    if (policy.factoryMode === "disabled") return blocked("Agent factory is disabled");
    const current = check(snapshot);
    if (typeof current === "string") return blocked(current);
    const before = eligible.selection.candidate, after = current.selection.candidate;
    if (before.id !== after.id || before.provider !== after.provider || before.destination !== after.destination ||
      before.model !== after.model || before.remote !== after.remote) return blocked("Model route changed during agent approval");
    return allocate(runId, policy.maxAgents, current, "created", decision.persist === true);
  }

  return Object.freeze<AgentRegistry>({
    consumerId,
    register(input) {
      requireOpen();
      const definition = agentDefinition(input);
      if (!store.register(definition)) throw new Error("Agent definition version must increase");
      return freezeSnapshot(definition);
    },
    list() { requireOpen(); return store.list().map(freezeSnapshot); },
    get(id, version) { requireOpen(); return freezeSnapshot(store.get(agentKey(id, "agent ID"), version)); },
    retire(id) { requireOpen(); return store.retire(agentKey(id, "agent ID")); },
    resolve,
    startExecution(instance) {
      requireOpen();
      const state = issued.get(instance);
      if (!state || state.started) throw new Error("Agent instance must be unused and issued by this registry");
      const execution = freezeSnapshot<AgentExecution>({
        id: randomUUID(), instanceId: instance.id, definition: instance.definition, selection: instance.selection,
      });
      store.saveExecution(execution);
      state.started = true;
      return execution;
    },
    getExecution(id) { requireOpen(); return freezeSnapshot(store.getExecution(agentKey(id, "agent execution ID"))); },
    close() {
      if (closed) return;
      store.close();
      closed = true;
    },
  });
}
