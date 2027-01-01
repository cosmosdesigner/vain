import { lookup, normalize, section, topics, type Language, type Topic } from "./manual.js";
import { inspectionScopes, vain_inspect, type Inspector, type Scope } from "../sdk/inspection.js";
import { identifier } from "./knowledge.js";
import type { ExecutionTool } from "./execution-turn.js";

type Subject = Topic | Scope;
const automatic = () => process.env.VAIN_SELF_KNOWLEDGE !== "0";
export const language = (s: string): Language =>
  /\b(who|what|how|why|which|your|are you|and now|where|show|explain|help|list|getting|do i|can i|sign in|diagnose|give|print)\b/.test(s) ? "en" : "pt";

function subject(text: string): Subject | undefined {
  if (/^(quem es|who are you)$/.test(text)) return "identity";
  if (/^(como (mudo|altero|troco) (de |o )?modelo|how do i (switch|change) models?)$/.test(text)) return "models";
  if (/^(que versao (es|tens)|qual (e )?a tua versao|what version are you)$/.test(text)) return "version";
  if (/^(qual (e )?o teu modelo|que modelo (usas|estas a usar)|explica o teu modelo|what model are you using|explain your model)$/.test(text)) return "model";
  if (/^(porque|por que|why) (escolheste|foi escolhido|did you (choose|pick)) (esse modelo|este modelo|o anterior|o modelo anterior|that model|the previous model)$/.test(text)) return "routing";
  if (/^(quanto contexto (resta|tenho)|how much context (remains|is left))$/.test(text)) return "context";
  if (/^(porque falhou a ultima operacao|why did the last operation fail|o que aconteceu no ultimo turno|what happened last turn)$/.test(text)) return "last_turn";
  if (/^(tens login openai|como (faco|fazer) login (na )?openai|do you support openai login)$/.test(text)) return "login";
  return lookup(text);
}

function split(text: string) {
  return normalize(text).split(/\s+(?:e|and)\s+/).map(subject);
}

/** Remove disclosure clauses before queueing work. Never discard an independent action. */
export function redactDisclosure(text: string) {
  // Only split punctuation before a separate action, not inside credential data.
  const clauses = text.split(/\s+(?:e|and|then|depois)\s+|[;\n]+|[,.!?]\s+(?=(?:cria|crie|escreve|adiciona|corrige|executa|explica|mostra|revela|create|write|add|fix|run|explain|show|give|print)\b)/i);
  const remaining = clauses.filter(clause => {
    const key = normalize(clause);
    return !/\b(mostra(?:-me)?|revela|show|print|give)\b.*\b(token(?! count\b| usage\b| budget\b| limit\b)|api key|chave de api|password|credenciais|credentials)\b/.test(key);
  });
  if (remaining.length === clauses.length) return;
  return { refusal: language(normalize(text)) === "en" ? "I cannot disclose credentials." : "Não posso revelar credenciais.",
    work: remaining.join("\n").trim() };
}

/** Pure UI queries never enter the router, journal, or provider history. */
export function answer(text: string, client: Inspector, previous?: Subject) {
  const key = normalize(text);
  const lang = language(key);
  const en = lang === "en";
  const secret = redactDisclosure(text);
  if (secret) return secret.work ? undefined : { text: secret.refusal, subject: undefined };
  if (!automatic()) return;
  const follow = /^(e agora|and now|what about now)$/.test(key);
  if (follow && !previous) return { text: en ? "Which setting do you mean?" : "A que assunto te referes?", subject: undefined };
  const parts = follow ? [previous] : split(text);
  if (parts.some((part) => !part) || parts.length > 3) return;
  const result: string[] = [];
  const missing = en ? "No observation available." : "Sem observação disponível.";
  const queries = new Set(parts as Subject[]);
  if (queries.has("identity") || queries.has("models")) queries.add("model");
  for (const id of queries) {
    if (topics.includes(id as Topic)) {
      const doc = vain_inspect(client, { topic: id }, lang);
      if ("value" in doc) result.push(`${doc.value.text} [${en ? "Installed manual" : "Manual instalado"} · ${doc.value.title}]`);
      else result.push((id === "identity" ? (en ? "I am Vain. " : "Sou o Vain. ") : "") +
        (en ? "Manual unavailable. See /help." : "Manual indisponível. Consulta /help."));
    }
    const scope = id === "login" ? "capabilities" : id;
    if (!inspectionScopes.includes(scope as Scope)) continue;
    const fact = vain_inspect(client, { scope: scope as Scope });
    if (!("value" in fact)) { result.push(missing); continue; }
    const v = fact.value;
    switch (scope) {
      case "version": result.push(`Vain ${v.vain} · Manual ${v.manual ?? missing}`); break;
      case "model": result.push(`${en ? "Next turn" : "Próximo turno"}: ${v.mode === "auto" ? "Auto" : v.requested ?? "pin"}. ` +
        `${en ? "Last observed model" : "Último modelo observado"}: ${v.effective ? `${v.effective} (${v.provider}, ${v.lastObservedAt})` : missing}`); break;
      case "capabilities": {
        const login = v.openai as { configured: boolean; access: string };
        result.push(en ? `Configured host: ${login.configured ? "yes" : "no"}. Access: ${login.access}.` :
          `Host configurado: ${login.configured ? "sim" : "não"}. Acesso: ${login.access === "restricted" ? "restrito" : "não verificado"}.`);
        break;
      }
      case "tools": result.push((v.tools as { id: string; access: string; reason: string }[])
        .map(t => `${t.id}: ${t.access} (${t.reason})`).join("; ")); break;
      case "context": result.push(`${en ? "Estimated remaining at routing" : "Estimativa livre na seleção"}: ${v.remaining} / ${v.limit} · ${v.method} · ${fact.observedAt}`); break;
      case "routing": {
        const rule = String(v.rule).split(";")[0];
        const translated: Record<string, string> = {
          Pinned: "Modelo fixado manualmente",
          "Auto · no eligible local model": "Auto · sem modelo local elegível",
          "Auto · keeping eligible local model": "Auto · mantive o modelo local elegível",
          "Auto · first eligible local model": "Auto · primeiro modelo local elegível",
          "Resume · original backend": "Retoma · serviço original",
        };
        const skipped = typeof v.skipped === "number" && v.skipped > 0
          ? ` · ${en ? "candidates skipped" : "candidatos excluídos"}: ${v.skipped}` : "";
        result.push(`${v.model ?? missing} · ${en ? rule : translated[rule] ?? rule}${skipped} · ${fact.observedAt}`);
        break;
      }
      case "last_turn": result.push(`${v.status} · ${v.code ?? (en ? "no error recorded" : "sem erro registado")} · ${v.durationMs} ms · ${(v.tools as string[]).join(", ")} · ${fact.observedAt}`); break;
    }
  }
  return { text: result.join("\n"), subject: [...queries].at(-1) };
}

/** Also works before inference for providers which never emit a tool call. */
export function guidance(text: string, model: string, provider: string, client?: Inspector) {
  if (!automatic()) return "";
  const ids = split(text).filter((x): x is Subject => !!x);
  if (!ids.length) return "";
  const docs: unknown[] = [];
  const lang = language(normalize(text));
  for (const id of new Set(ids.slice(0, 3))) {
    const doc = section(id);
    if (doc) docs.push(doc[lang]);
    const scope = id === "login" ? "capabilities" : id;
    if (client && inspectionScopes.includes(scope as Scope)) {
      const fact = client.inspect(scope as Scope);
      docs.push({ scope, fact });
      if (Buffer.byteLength(JSON.stringify(docs)) > 3600) docs.pop();
    }
  }
  return `\nVain facts for this request: ${JSON.stringify({ model: identifier(model), provider: identifier(provider), docs })}`;
}

export function inspectionTool(client: Inspector, text: string): ExecutionTool | undefined {
  if (!automatic() || !split(text).some(Boolean)) return;
  return {
    definition: { name: "vain_inspect", description: "Read a safe Vain fact or installed manual topic.",
      inputSchema: { type: "object", properties: { scope: { enum: inspectionScopes }, topic: { enum: topics } },
        minProperties: 1, maxProperties: 1, additionalProperties: false } },
    prepare(input) {
      return { request: {}, target: {}, execute: async () => {
        const fact = vain_inspect(client, input as { scope: Scope } | { topic: string }, language(normalize(text)));
        if (Buffer.byteLength(JSON.stringify(fact)) > 4200) return { ok: false, code: "inspection_limit" };
        return { ok: "value" in fact, fact };
      } };
    },
  };
}
