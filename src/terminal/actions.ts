export const actions = [
  ["/models", "Choose a model", "Ctrl+T"],
  ["/permissions", "Choose permission tier", ""],
  ["/sessions", "Open saved sessions", "Ctrl+R"],
  ["/summary", "Inspect the last turn summary"],
  ["/context", "Inspect the latest model request context"],
  ["/changes", "Inspect file changes"],
  ["/tools", "Inspect tool results", "Ctrl+D"],
  ["/details", "Toggle technical history"],
  ["/go", "Continue the paused queue"],
  ["/drop", "Remove the oldest queued prompt"],
  ["/resume", "Resume an unfinished turn"],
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
