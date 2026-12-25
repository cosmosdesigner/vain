/**
 * Vain · Policy decision interface for capability grants and tool invocations
 */

import type { Decision, PolicyDecisionRequest, ExtensionCapability } from "./index.js";

/** Extension policy for capability granting. */
export interface ExtensionPolicy {
  readonly capabilities: ReadonlyArray<ExtensionCapabilityGrant>;
}

/** A granted capability with constraints. */
export interface ExtensionCapabilityGrant {
  readonly type: "read" | "write" | "search" | "run";
  readonly pathPattern?: string;
  readonly commandName?: string;
  readonly reason?: string;
}

/** Validate a policy decision request against granted capabilities. */
export function validateCapability(request: PolicyDecisionRequest, policy: ExtensionPolicy): Decision {
  const grant = policy.capabilities.find((g) => {
    if (request.capabilityType && g.type !== request.capabilityType) return false;
    if (request.pathPattern && g.pathPattern && !isContainedPath(request.pathPattern, g.pathPattern)) return false;
    if (request.pathPattern && g.type === "read" && !g.pathPattern) return false;
    if (request.commandName && (g.type !== "run" || (g.commandName && g.commandName !== request.commandName))) return false;
    return true;
  });
  
  if (!grant) return "deny";
  if (request.commandName && grant.type !== "run") return "deny";
  
  return "allow";
}

function isContainedPath(candidate: string, root: string): boolean {
  const normalCandidate = normalizePath(candidate);
  const normalRoot = normalizePath(root);
  return normalRoot === "/" || normalCandidate === normalRoot || normalCandidate.startsWith(`${normalRoot}/`);
}

function normalizePath(value: string): string {
  const parts: string[] = [];
  for (const part of value.replaceAll("\\", "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`.replace(/\/+$/, "") || "/";
}
