import type { ModelBudget } from "./session-context.js";

export type Capability = "read" | "edit" | "run";
export type Runtime = "ollama" | "llama-server" | "splash" | "openai" | "openrouter";
export type DailyIntent = "ask" | "plan" | "code" | "review" | "ambiguous";
export type ModelEvidenceLevel = "discovered" | "protocol-compatible" | "task-validated";
export type CatalogModel = ModelBudget & {
  key: string;
  runtime: Runtime;
  model: string;
  endpoint?: string;
  digest?: string;
  evidence: string;
  tested: Capability[];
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

type Previous = { provider: string; model: string; destination?: string };
const same = (c: Candidate, previous?: Previous) => previous?.provider === c.backend &&
  previous.model === c.model.model && previous.destination === c.destination;

/** Config order is the offline benchmark preference (best first); never classify by inference. */
export async function selectRoute<C extends Candidate>(options: {
  candidates: readonly C[];
  pin?: string;
  previous?: Previous;
  required: readonly Capability[];
  availability: (item: C) => Promise<string | undefined>;
  remaining: (item: C) => number | undefined;
  signal: AbortSignal;
  /** Omit once the user has explicitly selected a mode or for an authorized continuation. */
  intent?: DailyIntent;
}) {
  const { candidates, pin, previous, required, availability, remaining, signal } = options;
  signal.throwIfAborted();
  if (options.intent === "ambiguous") throw new Error("Unclear intent. Choose Ask, Plan, Code or Review before routing.");
  const ordered = pin ? candidates.filter(({ model }) => model.key === pin) : [...candidates].sort((a, b) =>
    Number(a.remote) - Number(b.remote) || Number(same(b, previous)) - Number(same(a, previous)));
  const rejected: string[] = [];
  for (const item of ordered) {
    signal.throwIfAborted();
    const { model } = item;
    const evidence = modelEvidenceLevel(model, item.protocolCompatible);
    const missing = required.filter((capability) => !model.tested.includes(capability));
    const trial = item.trial && !item.remote && pin === model.key;
    const chat = model.chatOnly && pin === model.key;
    const functions = model.functionTools && evidence === "protocol-compatible" && pin === model.key;
    const eligible = evidence === "task-validated" || trial || chat || functions;
    const room = !eligible || (missing.length && !trial && !chat && !functions) ? undefined : remaining(item);
    const reason = model.chatOnly && !chat ? "select this chat-only model explicitly" :
      model.functionTools && !functions ? "select this function-verified model explicitly" :
      item.trial && !trial ? "select this unverified local model explicitly" :
      missing.length && !trial && !chat && !functions ? `not tested for ${missing.join(", ")}` :
      !eligible ? "no task validation evidence" : room === undefined
      ? "context does not fit" : await availability(item);
    signal.throwIfAborted();
    if (reason) { rejected.push(`${model.key}: ${reason}`); continue; }
    const skipped = !rejected.length ? "" : ` Skipped: ${rejected.slice(0, 3).join("; ")}` +
      `${rejected.length > 3 ? `; +${rejected.length - 3} more` : ""}.`;
    return { item, remaining: room!, evidence, reason: `${pin ? "Pinned" : item.remote ? "Auto · no eligible local model" :
      same(item, previous) ? "Auto · keeping eligible local model" : "Auto · first eligible local model"}; ${chat ?
      `${evidence === "protocol-compatible" ? "protocol-compatible; " : ""}chat only; no tools` :
      functions ? "function protocol verified; task capabilities not evaluated" : trial ?
      `${evidence}; unverified tool support` : required.length ? `tested ${required.join("+")} (task-validated)` :
      "task-validated"}; context fits${item.remote ? "; outbound approval required" : ""}.${skipped}`,
      rejected };
  }
  throw new Error(`${pin ? `Pinned model ${pin} cannot run this turn` : "No eligible model"}` +
    `${rejected.length ? ` (${rejected.join("; ")})` : " (check profile and catalog)"}. Use /models or /config.`);
}
