export const inspectionScopes = ["version", "model", "capabilities", "tools", "context",
  "routing", "diagnostics", "last_turn"] as const;
export type Scope = typeof inspectionScopes[number];
export type Fact<T> =
  | { status: "known" | "estimated"; value: T; source: string; observedAt: string }
  | { status: "unknown" | "restricted"; reason: string };
export type Inspection = Fact<Record<string, unknown>>;
/** Injected by a trusted client for one authorized session; never accepts a session ID. */
export interface Inspector {
  inspect(scope: Scope): Inspection;
  document(topic: string, language: "pt" | "en"): Inspection;
}

export function vain_inspect(client: Inspector, input: { scope: Scope } | { topic: string }, language: "pt" | "en" = "en"): Inspection {
  if (input && Object.keys(input).length === 1) {
    if ("scope" in input && inspectionScopes.includes(input.scope)) return client.inspect(input.scope);
    if ("topic" in input && typeof input.topic === "string" && input.topic.length <= 32) return client.document(input.topic, language);
  }
  return { status: "restricted", reason: "invalid_query" };
}
