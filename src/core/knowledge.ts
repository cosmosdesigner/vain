import { section, version, commands } from "./manual.js";
import type { Inspection, Inspector, Scope } from "../sdk/inspection.js";

export type Access = "scoped" | "approval" | "blocked" | "conditional";
export type KnowledgeState = {
  pin?: string;
  configured: boolean;
  cloud: boolean;
  tools(): { id: string; access: Access; reason: string }[];
};
export type Observation = {
  observedAt: string;
  model?: string; provider?: string;
  rule: string; skipped?: number;
  limit?: number; reserve?: number; remaining?: number;
  durationMs: number; status: string; code?: string; tools: string[];
  usage?: { input: number; output: number; reportedRounds: number };
};
const unknown = (reason: string): Inspection => ({ status: "unknown", reason });
const known = (value: Record<string, unknown>, source: string, observedAt = new Date().toISOString()): Inspection =>
  ({ status: "known", value, source, observedAt });
// Opaque paths, URLs, credentials and arbitrary provider messages are never facts.
export function identifier(value?: string) {
  return value && /^[a-z0-9][a-z0-9_.:-]{0,95}$/i.test(value) && !/^(sk-|Bearer|ghp_|eyJ)/i.test(value) ? value : undefined;
}

export function inspector(state: KnowledgeState, last?: Observation, effective = last): Inspector {
  const missing = unknown("no_observation");
  return {
    document(id, language) {
      const doc = section(id);
      if (!doc || (language !== "pt" && language !== "en")) return unknown("manual_unavailable");
      const suffix = id === "commands" ? ` ${commands().join(" ")}` : "";
      return known({ id: doc.id, version, title: doc.title, text: doc[language] + suffix }, "manual");
    },
    inspect(scope: Scope) {
      switch (scope) {
        case "version": return known({ vain: version, manual: section("identity") ? version : null }, "package");
        case "model": return known({ mode: state.pin ? "pin" : "auto", requested: identifier(state.pin),
          effective: identifier(effective?.model), provider: identifier(effective?.provider), lastObservedAt: effective?.observedAt }, "session");
        case "capabilities": return known({ openai: { supported: true, configured: state.configured,
          access: state.cloud ? "unverified" : "restricted" } }, "profile");
        case "tools": return known({ tools: state.tools().slice(0, 32).map(({ id, access, reason }) =>
          ({ id: identifier(id), supported: true, access, reason })) }, "registry");
        case "context": {
          if (!last || last.limit === undefined || last.remaining === undefined || last.reserve === undefined) return missing;
          return { status: "estimated", source: "route-preview", observedAt: last.observedAt, value: {
            limit: last.limit, reserved: last.reserve, remaining: last.remaining,
            occupied: last.limit - last.reserve - last.remaining, method: "JSON UTF-8 bytes + framing" } };
        }
        case "routing": return last ? known({ rule: last.rule, skipped: last.skipped,
          model: identifier(last.model), provider: identifier(last.provider) }, "router", last.observedAt) : missing;
        case "diagnostics": return last?.code ? known({ component: "turn", code: last.code }, "turn", last.observedAt) : missing;
        case "last_turn": return last ? known({ status: last.status, durationMs: last.durationMs,
          usage: last.usage && { input: last.usage.input, output: last.usage.output, reportedRounds: last.usage.reportedRounds },
          tools: last.tools.map(identifier).filter(Boolean), code: last.code }, "turn", last.observedAt) : missing;
        default: return { status: "restricted", reason: "invalid_scope" };
      }
    },
  };
}
