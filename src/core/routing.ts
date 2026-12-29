import type { ModelBudget } from "./session-context.js";

export type Capability = "read" | "edit" | "run";
export type Runtime = "ollama" | "llama-server" | "splash" | "openai";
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

export function taskCapabilities(text: string, previous: readonly Capability[] = []): Capability[] {
  const task = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const edit = /\b(add|change|edit|fix|implement|refactor|write|rewrite|update|remove|repair|replace|rename|patch|create|delete|move|modify|insert|adjust|restore|revert|adicion\w*|alter\w*|corrig\w*|implement\w*|atualiz\w*|substitu\w*|renome\w*|cri[ae]\w*|remov\w*)\b/.test(task);
  const run = /\b(run|rerun|execute|verify|test|tests|testes|build|compile|lint|execut\w*|verific\w*|testar|compil\w*)\b/.test(task);
  const read = /\b(find|read|where|explain|inspect|list|search|summari[sz]e|resumir|resuma|resumo|encontr\w*|onde|explic\w*|list\w*|procur\w*)\b/.test(task);
  if (edit || run) return ["read", ...(edit ? ["edit" as const] : []), ...(run ? ["run" as const] : [])];
  if (read) return ["read"];
  return previous.length ? [...previous] : ["read", "edit", "run"]; // Unknown intent: don't promote a read-only model.
}

export type Candidate = {
  model: CatalogModel; destination: string; backend: string; remote: boolean;
  /** Explicit, local-only trial. Never eligible in Auto, or presented as tested. */
  trial?: true;
};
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
}) {
  const { candidates, pin, previous, required, availability, remaining, signal } = options;
  const ordered = pin ? candidates.filter(({ model }) => model.key === pin) : [...candidates].sort((a, b) =>
    Number(a.remote) - Number(b.remote) || Number(same(b, previous)) - Number(same(a, previous)));
  const rejected: string[] = [];
  for (const item of ordered) {
    signal.throwIfAborted();
    const { model } = item;
    const missing = required.filter((capability) => !model.tested.includes(capability));
    const trial = item.trial && !item.remote && pin === model.key;
    const chat = model.chatOnly && pin === model.key;
    const functions = model.functionTools && pin === model.key;
    const room = missing.length && !trial && !chat && !functions ? undefined : remaining(item);
    const reason = model.chatOnly && !chat ? "select this chat-only model explicitly" :
      model.functionTools && !functions ? "select this function-verified model explicitly" :
      item.trial && !trial ? "select this unverified local model explicitly" :
      missing.length && !trial && !chat && !functions ? `not tested for ${missing.join(", ")}` : room === undefined
      ? "context does not fit" : await availability(item);
    signal.throwIfAborted();
    if (reason) { rejected.push(`${model.key}: ${reason}`); continue; }
    return { item, remaining: room!, reason: `${pin ? "Pinned" : item.remote ? "Auto · no eligible local model" :
      same(item, previous) ? "Auto · keeping eligible local model" : "Auto · first eligible local model"}; ${chat ? "chat only; no tools" :
      functions ? "function protocol verified; task capabilities not evaluated" : trial ?
      "unverified tool support" : `tested ${required.join("+")}`}; context fits${item.remote ? "; outbound approval required" : ""}.`,
      rejected };
  }
  throw new Error(`${pin ? `Pinned model ${pin} cannot run this turn` : "No eligible model"}` +
    `${rejected.length ? ` (${rejected.join("; ")})` : " (check profile and catalog)"}. Use /models or /config.`);
}
