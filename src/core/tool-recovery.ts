import type { ToolResult } from "./coding-turn.js";

type Call = { name: string; argumentsRaw: string };

export function argumentHint(name: string) {
  switch (name) {
    case "run": return 'Use {"command":"npm","args":["test"]}; never put arguments in command. Prefer search for listing and read for file contents.';
    case "patch": return 'Edit an existing file only. For a new file use write: {"path":"notes.md","content":"# Notes"}. For edits use the hash and exact text from read.';
    case "write": return 'Create a new file: {"path":"notes.md","content":"# Notes"}. It fails if the path exists; then read it and use patch to edit.';
    case "read": return 'Use {"path":"notes.md"} with an actual file path. Discover files with search first.';
    case "search": return 'Use {} to list files or {"query":"literal text"} to search.';
    default: return "Use only the declared fields and types in the tool schema.";
  }
}

// Derive identity from the recorded request even when validation failed
// before prepare(). Never use a repaired identity to dispatch a command.
function operation(call: Call, fallback: string) {
  let args;
  try { args = JSON.parse(call.argumentsRaw); } catch { return fallback; }
  if (!args || typeof args !== "object") return fallback;
  if (call.name === "run" && typeof args.command === "string") {
    const [command, ...words] = args.command.split(" ");
    const argv = args.args ?? [];
    if (Array.isArray(argv) && (!words.length || !argv.length) &&
        Object.keys(args).every(k => ["command", "args", "cwd"].includes(k))) {
      return JSON.stringify(["run", command, words.length ? words : argv, args.cwd ?? "."]);
    }
  }
  if (["read", "patch", "write"].includes(call.name) && typeof args.path === "string") {
    return JSON.stringify([call.name, args.path]);
  }
  if (call.name === "search") return JSON.stringify(["search", args.path ?? ".", args.query]);
  return fallback;
}

export class ToolProgress {
  private pending = new Map<string, string>();
  private uncertain = new Set<string>();

  get blocked() { return this.pending.size > 0; }
  uncertainWrite(path: unknown) { return typeof path === "string" && this.uncertain.has(path); }

  record(call: Call, result: ToolResult, target: Record<string, unknown>, fallback: string) {
    const key = operation(call, fallback);
    if (!result.ok) {
      if (result.code === "patch_outcome_unknown" && (call.name === "patch" || call.name === "write") && typeof target.path === "string") {
        this.uncertain.add(target.path);
      }
      this.pending.set(key, result.code ?? "failed");
      return;
    }
    this.pending.delete(key);
    if ((call.name === "patch" || call.name === "write") && result.created && result.verified && typeof target.path === "string") {
      const read = JSON.stringify(["read", target.path]);
      if (this.pending.get(read) === "missing_path") this.pending.delete(read);
    }
  }
}
