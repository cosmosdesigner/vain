import type {
  AgentDestination, AgentModelCandidate, AgentModelRejection, AgentModelRequest, AgentModelSelection,
} from "./agents.js";

export const compareAgentKeys = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const sameDestination = (a: AgentDestination, b: AgentDestination) =>
  a.provider === b.provider && a.destination === b.destination;
const permitted = (list: readonly AgentDestination[], candidate: AgentDestination) =>
  list.some((item) => sameDestination(item, candidate));
const text = (value: unknown) => typeof value === "string" && value.trim().length > 0;
const validDestination = (value: AgentDestination) =>
  !!value && text(value.provider) && text(value.destination);

function measured(candidate: AgentModelCandidate, capabilities: readonly string[]) {
  let coverage = 0, rate = 0;
  let attempts = 0n;
  for (const capability of capabilities) {
    const records = candidate.evidence?.filter((item) => item.capability === capability);
    // Missing or ambiguous evidence cannot be presented as a task validation.
    if (records?.length !== 1) continue;
    const item = records[0];
    if (!Number.isSafeInteger(item.attempts) || item.attempts <= 0 ||
      !Number.isSafeInteger(item.successes) || item.successes < 0 || item.successes > item.attempts) continue;
    coverage++;
    attempts += BigInt(item.attempts);
    rate += item.successes / item.attempts;
  }
  return { coverage, attempts, rate: coverage ? rate / coverage : 0 };
}

function validList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && Array.from(value).every(text);
}

function snapshotCandidate(candidate: AgentModelCandidate): AgentModelCandidate {
  const { id, model, provider, destination, remote, available, protocolCompatible, contextWindow, capabilities, evidence } = candidate;
  const counts = new Map<string, number>();
  const measurements = Array.isArray(evidence) ? evidence.flatMap((item) => {
    if (!item || !text(item.capability)) return [];
    counts.set(item.capability, (counts.get(item.capability) ?? 0) + 1);
    if (!Number.isSafeInteger(item.attempts) || item.attempts <= 0 ||
      !Number.isSafeInteger(item.successes) || item.successes < 0 || item.successes > item.attempts) return [];
    return [{ capability: item.capability, successes: item.successes, attempts: item.attempts }];
  }) : undefined;
  return {
    id, model, provider, destination, remote, available, protocolCompatible, contextWindow,
    capabilities: [...capabilities],
    ...(measurements ? { evidence: measurements.filter((item) => counts.get(item.capability) === 1) } : {}),
  };
}

/** Select once, without discovery, inference, or any data-transfer side effects. */
export function selectAgentModel(request: AgentModelRequest): AgentModelSelection {
  const { candidates, destinations, outboundConsent, localOnly, pin, lockedDestination, requirements, contextTokens } = request;
  const rejected: AgentModelRejection[] = [];
  const blocked = (reason: string): AgentModelSelection => ({ status: "blocked", reason, rejected });
  if (!Number.isSafeInteger(contextTokens) || contextTokens < 0) return blocked("Invalid context token estimate");
  if ((pin !== undefined && !text(pin)) || (requirements?.pin !== undefined && !text(requirements.pin))) {
    return blocked("Invalid model pin");
  }
  if (pin !== undefined && requirements?.pin !== undefined && pin !== requirements.pin) {
    return blocked("Task and agent model pins conflict");
  }
  if (!Array.isArray(destinations) || !Array.from(destinations).every(validDestination) ||
    (outboundConsent !== undefined && (!Array.isArray(outboundConsent) || !Array.from(outboundConsent).every(validDestination))) ||
    (requirements?.destinations !== undefined &&
      (!Array.isArray(requirements.destinations) || !Array.from(requirements.destinations).every(validDestination))) ||
    (localOnly !== undefined && typeof localOnly !== "boolean") ||
    (lockedDestination !== undefined && !validDestination(lockedDestination))) return blocked("Invalid model routing policy");
  if ((request.capabilities !== undefined && !validList(request.capabilities)) ||
    (requirements?.capabilities !== undefined && !validList(requirements.capabilities))) return blocked("Invalid model capabilities");
  const routePin = pin ?? requirements?.pin;
  const required = [...new Set([...(request.capabilities ?? []), ...(requirements?.capabilities ?? [])])].sort(compareAgentKeys);
  if (!Array.isArray(candidates) || Array.from(candidates).some((item) => !item || !text(item.id)) ||
    new Set(candidates.map((item) => item.id)).size !== candidates.length) return blocked("Model route IDs must be unique and nonempty");

  const eligible: { candidate: AgentModelCandidate; evidence: ReturnType<typeof measured> }[] = [];
  for (const candidate of [...candidates].sort((a, b) => compareAgentKeys(a.id, b.id))) {
    if (routePin !== undefined && routePin !== candidate.id) continue;
    const reason = !validDestination(candidate) || !text(candidate.model) ||
      typeof candidate.remote !== "boolean" ? "invalid model route" :
      lockedDestination && !sameDestination(lockedDestination, candidate) ? "different provider or destination from locked route" :
      !permitted(destinations, candidate) ? "destination not allowed by task policy" :
      requirements?.destinations && !permitted(requirements.destinations, candidate) ? "destination not requested by agent" :
      candidate.remote && localOnly ? "local-only policy" :
      candidate.remote && !permitted(outboundConsent ?? [], candidate) ? "outbound consent required" :
      candidate.protocolCompatible !== true ? "protocol compatibility not verified" :
      candidate.available !== true ? "unavailable" :
      !validList(candidate.capabilities) || required.some((name) => !candidate.capabilities.includes(name)) ?
        "missing required model capabilities" :
      !Number.isSafeInteger(candidate.contextWindow) || candidate.contextWindow <= 0 ||
      contextTokens > candidate.contextWindow ? "context does not fit" : undefined;
    if (reason) rejected.push({ id: candidate.id, reason });
    else {
      const snapshot = snapshotCandidate(candidate);
      eligible.push({ candidate: snapshot, evidence: measured(snapshot, required) });
    }
  }

  eligible.sort((a, b) => Number(a.candidate.remote) - Number(b.candidate.remote) ||
    b.evidence.coverage - a.evidence.coverage || b.evidence.rate - a.evidence.rate ||
    (a.evidence.attempts < b.evidence.attempts ? 1 : a.evidence.attempts > b.evidence.attempts ? -1 : 0) ||
    compareAgentKeys(a.candidate.id, b.candidate.id));
  const preferred = eligible[0];
  if (!preferred) {
    const detail = rejected.length ? `: ${rejected.map(({ id, reason }) => `${id}: ${reason}`).join("; ")}` : "";
    return blocked(`${routePin !== undefined ? `Pinned model ${routePin} is not eligible` : "No eligible model"}${detail}`);
  }
  const { candidate, evidence } = preferred;
  const prefix = routePin !== undefined ? "Pinned" : candidate.remote ? "Auto · no eligible local route" : "Auto · local route";
  const evidenceReason = evidence.coverage ?
    `measured ${evidence.coverage}/${required.length} required capabilities; mean success ${(100 * evidence.rate).toFixed(1)}% across ${evidence.attempts} attempts` :
    "no measurements for required capabilities";
  return {
    status: "selected", candidate, rejected,
    reason: `${prefix}; ${evidenceReason}; context fits${candidate.remote ? "; outbound consent granted" : ""}.`,
  };
}
