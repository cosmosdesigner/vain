export const actions = [
  ["/models", "Choose a model", "Ctrl+T"],
  ["/mode", "Choose a turn mode"],
  ["/permissions", "Choose permission tier", ""],
  ["/permit", "Permitir comandos (correr sem pedir aprovação)"],
  ["/skill", "Gerir skills reutilizáveis"],
  ["/sessions", "Open saved sessions", "Ctrl+R"],
  ["/status", "Show current state, profile, route and next step"],
  ["/history", "Search session activity"],
  ["/report", "View sanitized session evidence counts"],
  ["/checkpoints", "Choose a completed turn to fork"],
  ["/fork", "Fork through the latest completed turn"],
  ["/summary", "Inspect the last turn summary"],
  ["/context", "Inspect the latest model request context"],
  ["/changes", "Inspect file changes"],
  ["/diff", "Open the latest recorded diff"],
  ["/verify", "Open the first failed verification"],
  ["/scripts", "Discover package scripts without running them"],
  ["/tools", "Inspect tool results", "Ctrl+D"],
  ["/details", "Toggle technical history"],
  ["/go", "Continue the paused queue"],
  ["/drop", "Remove the oldest queued prompt"],
  ["/resume", "Resume an unfinished turn"],
  ["/orchestrate", "Open experimental orchestration"],
  ["/recover", "Inspect recovery options"],
  ["/continue", "Continue a partial result in a new turn"],
  ["/addons", "Manage add-ons"],
  ["/profile", "Show workspace profile"],
  ["/config", "Show configuration diagnostics"],
  ["/help", "Show keys and commands"],
] as const;

export function matchesChoice(label: string, filter: string) {
  const text = label.toLowerCase();
  return filter.toLowerCase().trim().split(/\s+/).every((word) => text.includes(word));
}

export function statusLine(state: string, queue: number, paused: boolean, route: string) {
  return [state, queue ? `queue:${queue}${paused ? " paused (/go · /drop)" : " (/drop)"}` : "", route, "Ctrl+P actions"]
    .filter(Boolean).join("  ·  ");
}
