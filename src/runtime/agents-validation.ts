import type { AgentBudget, AgentDefinition, AgentDestination, AgentModelRequirements, AgentPolicy, AgentProposal } from "./agents.js";

const isText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const positiveInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const nonnegativeInt = (value: unknown): value is number => value === 0 || positiveInt(value);

function record(input: unknown, fields: readonly string[], label: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
    (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) ||
    Reflect.ownKeys(input).some((key) => typeof key !== "string" || !fields.includes(key) ||
      !("value" in Object.getOwnPropertyDescriptor(input, key)!))) {
    throw new Error(`Invalid ${label} schema`);
  }
  // Avoid inheriting any values from Object.prototype.
  return Object.assign(Object.create(null), input);
}

export function agentText(input: unknown, label: string): string {
  if (!isText(input)) throw new Error(`Invalid ${label}: expected nonempty text`);
  return input;
}

export function agentKey(input: unknown, label: string): string {
  const key = agentText(input, label);
  // Node's SQLite text binding encodes UTF-8. Distinct isolated UTF-16 surrogates
  // would otherwise both be replaced with U+FFFD and address the same row.
  if (!key.isWellFormed()) throw new Error(`Invalid ${label}: expected well-formed Unicode`);
  return key;
}

export function agentTexts(input: unknown, label: string): string[] {
  if (!Array.isArray(input)) throw new Error(`Invalid ${label}: expected an array`);
  const result = Array.from(input, (item) => agentText(item, label));
  if (new Set(result).size !== result.length) throw new Error(`Invalid ${label}: duplicate entries`);
  return result;
}

export function agentBudget(input: unknown): AgentBudget {
  const { modelRounds, toolCalls, timeoutMs } = record(input, ["modelRounds", "toolCalls", "timeoutMs"], "agent budget");
  if (!positiveInt(modelRounds) || !nonnegativeInt(toolCalls) || !positiveInt(timeoutMs)) {
    throw new Error("Invalid agent budget: modelRounds/timeoutMs must be positive integers and toolCalls nonnegative");
  }
  return { modelRounds, toolCalls, timeoutMs };
}

function agentDestinations(input: unknown): AgentDestination[] {
  if (!Array.isArray(input)) throw new Error("Invalid agent destinations: expected an array");
  const result = Array.from(input, (item) => {
    const { provider, destination } = record(item, ["provider", "destination"], "agent destination");
    return { provider: agentText(provider, "provider"), destination: agentText(destination, "destination") };
  });
  if (new Set(result.map((item) => JSON.stringify([item.provider, item.destination]))).size !== result.length) {
    throw new Error("Invalid agent destinations: duplicate entries");
  }
  return result;
}

function agentModel(input: unknown): AgentModelRequirements {
  const { pin, capabilities, destinations } = record(input, ["pin", "capabilities", "destinations"], "agent model");
  return {
    ...(pin !== undefined ? { pin: agentText(pin, "model pin") } : {}),
    ...(capabilities !== undefined ? { capabilities: agentTexts(capabilities, "model capabilities") } : {}),
    ...(destinations !== undefined ? { destinations: agentDestinations(destinations) } : {}),
  };
}

const proposalFields = ["instructions", "capabilities", "tools", "model", "budget"];
function definitionBody(input: Record<string, unknown>): AgentProposal {
  return {
    instructions: agentText(input.instructions, "agent instructions"),
    capabilities: agentTexts(input.capabilities, "agent capabilities"),
    tools: agentTexts(input.tools, "agent tools"),
    model: agentModel(input.model),
    budget: agentBudget(input.budget),
  };
}

export function agentProposal(input: unknown): AgentProposal {
  return definitionBody(record(input, proposalFields, "agent proposal"));
}

export function agentDefinition(input: unknown): AgentDefinition {
  const item = record(input, [...proposalFields, "id", "version"], "agent definition");
  if (!positiveInt(item.version)) throw new Error("Invalid agent version: expected a positive integer");
  return { id: agentKey(item.id, "agent ID"), version: item.version, ...definitionBody(item) };
}

export function agentPolicy(input: AgentPolicy): AgentPolicy {
  const { tools, budget, maxAgents, factoryMode } = input;
  if (!nonnegativeInt(maxAgents)) throw new Error("Invalid agent limit: expected a nonnegative integer");
  if (factoryMode !== "disabled" && factoryMode !== "approval-required" && factoryMode !== "automatic") {
    throw new Error("Invalid agent factory mode");
  }
  return { tools: agentTexts(tools, "policy tools"), budget: agentBudget(budget), maxAgents, factoryMode };
}
