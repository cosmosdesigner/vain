import type { ModelBudget } from "./session-context.js";

export type Capability = "read" | "edit" | "run";
export type Runtime = "ollama" | "llama-server" | "splash" | "openai" | "openrouter";
export type DailyIntent = "ask" | "plan" | "code" | "review" | "ambiguous";
export type ModelEvidenceLevel = "discovered" | "protocol-compatible" | "task-validated";
export type CapabilityMeasurement = { capability: Capability; attempts: number; successes: number };
export type CatalogModel = ModelBudget & {
  key: string;
  runtime: Runtime;
  model: string;
  endpoint?: string;
  digest?: string;
  evidence: string;
  tested: Capability[];
  measurements?: CapabilityMeasurement[];
  chatOnly?: true;
  functionTools?: true;
  /** Ollama thinking control; sent as the top-level `think` parameter. Levels are model-defined. */
  think?: boolean | string;
};

// Lexical only: ignore quoted examples and command paths, but retain an explicit run/test verb.
const normalizedTask = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
  .replace(/[’‘]/g, "'").replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”/g, " quoted ");
const editVerb = /^(?:add|change|edit|fix|implement|refactor|write|rewrite|update|remove|repair|replace|rename|patch|create|delete|move|modify|insert|adjust|restore|revert|adicion\w*|alter(?:a|ar|e|em)|corrig\w*|implement\w*|refator\w*|escrev\w*|atualiz\w*|substitu\w*|renome\w*|cri(?:a|ar|e|em)|remov\w*)\b/;
const runVerb = /^(?:run|rerun|execute|reexecute|test|build|compile|lint|corr[ea](?:r)?|execut\w*|reexecut\w*|test(?:a|ar|e)|compil\w*)\b/;
const reviewVerb = /^(?:review|audit|critique|rev(?:e|er|isa|isar|ise|eja)|faz (?:uma )?revisao|audita\w*|avalia\w*)\b/;
const planVerb = /^(?:plan|outline|propose|plane[ia]\w*|planear|planifica\w*|propo(?:e|r)|elabora (?:um )?plano|(?:draft|make|prepare) (?:a )?plan|faz (?:um )?plano)\b/;
const askVerb = /^(?:find|read|where|why|what|which|who|when|how|explain|inspect|list|search|summari[sz]e|describe|show|tell me|analyse|analyze|onde|porque|por que|qual|quais|quem|quando|como|o que|explic\w*|inspecion\w*|resum\w*|faz (?:um )?resumo|encontr\w*|list\w*|procur\w*|mostr\w*|descrev\w*|analis\w*)\b/;
const verifyVerb = /^(?:verify|check|verific\w*|confirma\w*|valida\w*)\b/;
const negation = /\b(?:do not|don't|never|without|avoid|nao|sem|evita(?:r)?)\s+(?:(?:make|making|any|fazer|faca|de|to)\s+)*/.source;
const noEdit = new RegExp(`${negation}(?:edit\\w*|writ\\w*|chang\\w*|modif\\w*|implement\\w*|alter\\w*|escrev\\w*|escrit\\w*|mud\\w*|mex\\w*|corrig\\w*)\\b`);
const noRun = new RegExp(`${negation}(?:run\\w*|execut\\w*|corr[ea]r?|testar)\\b`);
const readOnly = /\bread[- ]only\b|\bso leitura\b/;

function intentSignals(prompt: string) {
  const task = normalizedTask(prompt);
  const flags = { edit: false, run: false, ask: false, plan: false, review: false, conflict: false };
  for (const sentence of task.split(/[,;!?\n]+|\.(?=\s|$)|\b(?:and then|e depois|then|afterwards|depois|em seguida)\s+/)) {
    let subordinate = false, planning = false;
    for (const part of sentence.split(/\b(?:and|e)\s+/)) {
      const clause = part.trim().replace(/^(?:(?:please|por favor)\s+|(?:can|could|would|will) you\s+|(?:podes?|poderias?|consegues?|quero que|pretendo que)\s+)+/, "");
      if (subordinate) continue;
      const edit = editVerb.test(clause);
      const run = runVerb.test(clause) || /^(?:(?:verify|check) (?:the )?tests? (?:pass|actually run)|verific\w* (?:se )?(?:os )?testes passam)\b/.test(clause);
      if (edit || run) {
        if (planning) flags.conflict = true; // A bare conjunction may still belong to the requested plan.
        else { flags.edit ||= edit; flags.run ||= run; }
      } else if (planVerb.test(clause)) {
        flags.plan = planning = true;
        subordinate = /\b(?:to|how to|para|como)\b/.test(clause);
      } else if (reviewVerb.test(clause) || verifyVerb.test(clause)) flags.review = true;
      else if (askVerb.test(clause)) {
        flags.ask = true;
        subordinate = /\b(?:how to|whether to|como)\b/.test(clause);
      }
    }
  }
  flags.conflict ||= (flags.edit && noEdit.test(task)) || (flags.run && noRun.test(task)) ||
    ((flags.edit || flags.run) && readOnly.test(task));
  return flags;
}

/** Uncertain or conflicting wording is not permission to change files or run commands. */
export function inferDailyMode(prompt: string): DailyIntent {
  const { edit, run, ask, plan, review, conflict } = intentSignals(prompt);
  if (conflict) return "ambiguous";
  if (edit || run) return "code";
  if (plan) return "plan";
  if (review) return "review";
  return ask ? "ask" : "ambiguous";
}

export function taskCapabilities(text: string, previous: readonly Capability[] = []): Capability[] {
  const { edit, run, ask, plan, review, conflict } = intentSignals(text);
  if (conflict) return ["read", "edit", "run"]; // Legacy capability filter, not an authorization decision.
  if (edit || run) return ["read", ...(edit ? ["edit" as const] : []), ...(run ? ["run" as const] : [])];
  if (ask || plan || review) return ["read"];
  return previous.length ? [...previous] : ["read", "edit", "run"]; // Unknown intent: don't promote a read-only model.
}

export type Candidate = {
  model: CatalogModel; destination: string; backend: string; remote: boolean;
  /** Observed protocol round trip for this exact route, not a catalog advertisement. */
  protocolCompatible?: true;
  /** Explicit, local-only trial. Never eligible in Auto, or presented as tested. */
  trial?: true;
};

/** Existing catalog fields are operator evidence, not proof inferred from model advertisements. */
export function modelEvidenceLevel(model: CatalogModel, protocolCompatible = false): ModelEvidenceLevel {
  if (model.evidence.trim() && !model.chatOnly && !model.functionTools && model.tested.length) return "task-validated";
  return protocolCompatible || (model.functionTools && model.evidence.trim()) ? "protocol-compatible" : "discovered";
}

export function validModelMeasurements(model: CatalogModel): boolean {
  const { measurements } = model;
  if (measurements === undefined) return true;
  if (!Array.isArray(measurements) || !measurements.length || modelEvidenceLevel(model) !== "task-validated") return false;
  const seen = new Set<Capability>();
  for (const record of measurements) {
    if (!record || !model.tested.includes(record.capability) || seen.has(record.capability) ||
      !Number.isSafeInteger(record.attempts) || record.attempts <= 0 ||
      !Number.isSafeInteger(record.successes) || record.successes < 0 || record.successes > record.attempts) return false;
    seen.add(record.capability);
  }
  return true;
}

function measured(model: CatalogModel, required: readonly Capability[]) {
  const { measurements } = model;
  if (!measurements || !validModelMeasurements(model)) return;
  let attempts = 0n, numerator = 0n, denominator = 1n;
  for (const capability of required) {
    const record = measurements.find(record => record.capability === capability);
    if (!record) return;
    const count = BigInt(record.attempts);
    attempts += count;
    // Compare the unweighted mean of capability rates exactly, including ties at large counts.
    numerator = numerator * count + BigInt(record.successes) * denominator;
    denominator *= count;
  }
  denominator *= BigInt(required.length);
  return { attempts, numerator, denominator };
}

const fitsContext = (room: number | undefined): room is number =>
  room !== undefined && Number.isFinite(room) && room >= 0;

function rankLocalAlternatives<C extends Candidate>(
  ordered: C[], start: number, required: readonly Capability[], contextRoom: (item: C) => number | undefined,
) {
  if (!required.length) return;
  const alternatives = [];
  for (let index = start; index < ordered.length; index++) {
    const item = ordered[index];
    if (item.remote) break;
    if (item.trial || modelEvidenceLevel(item.model) !== "task-validated" ||
      required.some(capability => !item.model.tested.includes(capability))) continue;
    alternatives.push({ item, index, score: measured(item.model, required) });
  }
  if (alternatives.filter(({ score }) => score).length < 2) return;
  const comparable = alternatives.filter(({ item }) => fitsContext(contextRoom(item)));
  const ranked = comparable.flatMap(entry => entry.score ? [{ ...entry, score: entry.score }] : []);
  if (ranked.length < 2 || ranked.length !== comparable.length) return;
  ranked.sort((a, b) => {
    const x = a.score, y = b.score;
    const difference = y.numerator * x.denominator - x.numerator * y.denominator;
    return difference > 0n ? 1 : difference < 0n ? -1 :
      y.attempts > x.attempts ? 1 : y.attempts < x.attempts ? -1 : a.index - b.index;
  });
  // Keep the positions of excluded candidates so their existing diagnostics still apply.
  ranked.forEach(({ item }, i) => { ordered[comparable[i].index] = item; });
  return new Map(ranked.map(({ item, score }) => [item, score] as const));
}

type Previous = { provider: string; model: string; destination?: string };
const same = (c: Candidate, previous?: Previous) => previous?.provider === c.backend &&
  previous.model === c.model.model && previous.destination === c.destination;

const availabilityMessages = {
  "function-verification-required": "validate function tools for the connected account in /models",
  "model-not-served": "model not installed/served",
  "login-or-model-ineligible": "login required or model not eligible",
  "local-artifact-required": "Ollama did not report an installed local artifact",
  "digest-changed": "model digest changed; retest capabilities",
  "chatgpt-signed-out": "No active ChatGPT session. Connect the account in /models.",
  "chatgpt-expired": "ChatGPT session expired. Reconnect in /models.",
  "chatgpt-account-changed": "ChatGPT account changed. Reconnect and review outbound consent again.",
  "chatgpt-plan-incompatible": "ChatGPT plan or model access denied (HTTP 403). Check access in /models.",
  "chatgpt-credential-unavailable": "Could not read the ChatGPT login. Check the credential store or reconnect in /models.",
  "rate-limit": "endpoint rate limited; try again later",
  "endpoint-unavailable": "endpoint unavailable",
} as const;
export type RouteAvailabilityFailure = keyof typeof availabilityMessages;
export const routeAvailabilityMessage = (code: RouteAvailabilityFailure) => availabilityMessages[code];

const rejectionMessages = {
  "local-only": "remote destination blocked by local-only routing",
  "chat-pin-required": "select this chat-only model explicitly",
  "function-pin-required": "select this function-verified model explicitly",
  "trial-pin-required": "select this unverified local model explicitly",
  "validation-required": "no task validation evidence",
  "context-does-not-fit": "context does not fit",
  ...availabilityMessages,
} as const;
export type RouteRejection = { key: string } & (
  { code: keyof typeof rejectionMessages } | { code: "missing-capabilities"; missing: readonly Capability[] }
);
const routeLabel = (key: string) => key.length > 0 && key.length <= 48 && !/[^a-zA-Z0-9_-]/.test(key)
  ? key : "(invalid model key)";
const rejectionLabel = (entry: RouteRejection) => `${entry.key}: ${entry.code === "missing-capabilities"
  ? `not tested for ${entry.missing.join(", ")}` : rejectionMessages[entry.code]}`;
const rejectionLimit = 3;
const summarize = (rejected: readonly string[], count: number) => rejected.join("; ") +
  (count > rejected.length ? `; +${count - rejected.length} more` : "");

export class RouteSelectionError extends Error {
  constructor(message: string, readonly rejections: readonly RouteRejection[] = [], readonly rejectedCount = 0) {
    super(message);
    this.name = "RouteSelectionError";
  }
}

/** Catalog order is the default preference; compare only fully measured local alternatives. */
export async function selectRoute<C extends Candidate>(options: {
  candidates: readonly C[];
  pin?: string;
  previous?: Previous;
  required: readonly Capability[];
  /** Only recognized diagnostic codes are displayed; opaque failures use a fixed label. */
  availability: (item: C) => Promise<string | undefined>;
  remaining: (item: C) => number | undefined;
  signal: AbortSignal;
  /** Enforced before inspecting context or probing a remote candidate, including explicit pins. */
  localOnly?: boolean;
  /** Omit once the user has explicitly selected a mode or for an authorized continuation. */
  intent?: DailyIntent;
}) {
  const { candidates, pin, previous, required, availability, remaining, signal, localOnly } = options;
  signal.throwIfAborted();
  if (options.intent === "ambiguous") {
    throw new RouteSelectionError("Unclear intent. Choose Ask, Plan, Code or Review before routing.");
  }
  const ordered = pin ? candidates.filter(({ model }) => model.key === pin) : [...candidates].sort((a, b) =>
    Number(a.remote) - Number(b.remote) || Number(same(b, previous)) - Number(same(a, previous)));
  const rejections: RouteRejection[] = [];
  let rejectedCount = 0;
  const reject = (entry: RouteRejection) => {
    rejectedCount++;
    if (rejections.length < rejectionLimit) rejections.push(entry);
  };
  const rooms = new Map<C, number | undefined>();
  const contextRoom = (item: C) => {
    if (!rooms.has(item)) {
      signal.throwIfAborted();
      rooms.set(item, remaining(item));
    }
    return rooms.get(item);
  };
  let consideredRanking = false;
  let ranking: ReturnType<typeof rankLocalAlternatives<C>>;
  for (let index = 0; index < ordered.length; index++) {
    signal.throwIfAborted();
    if (!pin && !consideredRanking && !ordered[index].remote && !same(ordered[index], previous)) {
      // The previous local route is still checked first, including its availability.
      consideredRanking = true;
      ranking = rankLocalAlternatives(ordered, index, [...new Set(required)], contextRoom);
    }
    const item = ordered[index];
    const { model } = item;
    const key = routeLabel(model.key);
    if (localOnly && item.remote) { reject({ key, code: "local-only" }); continue; }

    const evidence = modelEvidenceLevel(model, item.protocolCompatible);
    const missing = [...new Set(required.filter((capability) => !model.tested.includes(capability)))];
    const trial = item.trial && !item.remote && pin === model.key;
    const chat = model.chatOnly && pin === model.key;
    const functions = model.functionTools && evidence === "protocol-compatible" && pin === model.key;
    if (model.chatOnly && !chat) { reject({ key, code: "chat-pin-required" }); continue; }
    if (model.functionTools && !functions) { reject({ key, code: "function-pin-required" }); continue; }
    if (item.trial && !trial) { reject({ key, code: "trial-pin-required" }); continue; }
    if (!trial && !chat && !functions) {
      if (missing.length) { reject({ key, code: "missing-capabilities", missing }); continue; }
      if (evidence !== "task-validated") { reject({ key, code: "validation-required" }); continue; }
    }

    const room = rooms.has(item) ? rooms.get(item) : remaining(item);
    if (!fitsContext(room)) {
      reject({ key, code: "context-does-not-fit" }); continue;
    }
    signal.throwIfAborted();
    let failure: string | undefined;
    try { failure = await availability(item); }
    catch { failure = "endpoint-unavailable"; }
    signal.throwIfAborted();
    if (failure !== undefined) {
      const code = typeof failure === "string" && Object.hasOwn(availabilityMessages, failure)
        ? failure as RouteAvailabilityFailure : "endpoint-unavailable";
      reject({ key, code }); continue;
    }
    const rejected = rejections.map(rejectionLabel);
    const skipped = rejectedCount ? ` Skipped: ${summarize(rejected, rejectedCount)}.` : "";
    const score = ranking?.get(item);
    const basis = score ? `; catalog measurements for ${[...new Set(required)].join("+")}: mean success ${
      (100 * Number(score.numerator) / Number(score.denominator)).toFixed(1)}% across ${score.attempts} attempts` : "";
    return { item, remaining: room, evidence, reason: `${pin ? "Pinned" : item.remote ? "Auto · no eligible local model" :
      same(item, previous) ? "Auto · keeping eligible local model" : score ?
        "Auto · evidence-ranked local model" : "Auto · first eligible local model"}; ${chat ?
      `${evidence === "protocol-compatible" ? "protocol-compatible; " : ""}chat only; no tools` :
      functions ? "function protocol verified; task capabilities not evaluated" : trial ?
      `${evidence}; unverified tool support` : required.length ? `tested ${required.join("+")} (task-validated)` :
       "task-validated"}${basis}; context fits${item.remote ? "; outbound approval required" : ""}.${skipped}`,
       rejected, rejections, rejectedCount };
  }
  const details = rejectedCount ? summarize(rejections.map(rejectionLabel), rejectedCount) : "check profile and catalog";
  throw new RouteSelectionError(`${pin ? `Pinned model ${routeLabel(pin)} cannot run this turn` : "No eligible model"}` +
    ` (${details}). ${localOnly ? "Routing is local-only. " : ""}Use /models or /config.`, rejections, rejectedCount);
}
