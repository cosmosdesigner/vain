import type { ToolResult } from "./execution-turn.js";

export const isInspection = (tool: string) => ["read", "search", "vain_inspect"].includes(tool);
export const isFileEdit = (tool: string) => ["patch", "write", "mkdir"].includes(tool);
export const pathKey = (path: string) => path.split("/").filter((part) => part && part !== ".").join("/");
export const commandKey = ({ command, args, cwd = "." }: Record<string, unknown>) => JSON.stringify([command, args, cwd]);

export function parseToolResult(raw: string): ToolResult | undefined {
  try {
    const result = JSON.parse(raw);
    if (typeof result?.ok === "boolean") return result;
  } catch { /* Missing or malformed evidence never confirms an effect. */ }
}

export const interruptedResult = (code: unknown) =>
  code === "cancelled" || code === "command_timeout" || code === "tool_timeout";

export const observedExit = (result: ToolResult) => Number.isInteger(result.exitCode) && result.signal == null &&
  (result.ok === true ? result.code === undefined && result.exitCode === 0 : result.code === "nonzero_exit" && result.exitCode !== 0);

export function confirmedChange(tool: string, result: ToolResult): result is ToolResult & { path: string } {
  return isFileEdit(tool) && result.ok === true && result.verified === true && result.changed === true &&
    typeof result.path === "string" && result.path.length > 0;
}

/** Classify a journalled intent, not a call rejected before it could start. */
export function uncertainEffect(tool: string, result?: ToolResult): boolean {
  if (isInspection(tool)) return false;
  if (!result || result.signal != null) return true;
  if (result.ok) {
    if (tool === "run") return !observedExit(result);
    if (isFileEdit(tool)) return result.verified !== true || (result.changed !== false && !confirmedChange(tool, result));
    return false;
  }
  if (result.code === "denied") return false;
  if (tool === "run") {
    return !observedExit(result) && !["spawn_error", "stale_cwd", "sandbox_unavailable", "command_unavailable"].includes(result.code ?? "");
  }
  if (isFileEdit(tool)) return !["stale_file", "patch_not_applied"].includes(result.code ?? "");
  return true;
}
