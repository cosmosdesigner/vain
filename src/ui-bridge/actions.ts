import { actions as catalog } from "../terminal/actions.js";
import type { Conversation } from "../terminal/conversation.js";
import { workLines } from "../terminal/transcript.js";

type Action = (conversation: Conversation, argument?: string) => void | Promise<void>;
const actions = new Map<string, Action>([
  ["/actions", c => {
    c.dismiss();
    c.sheet = { title: "Actions", choices: catalog.filter(([name]) => actions.has(name) && !argumentRequired.has(name)).map(([name, label]) => ({
      label: `${label} · ${name}`, choose: () => { c.dismiss(); return runAction(c, name); },
    })) };
    c.changed();
  }],
  ["/help", c => c.showDetail("Vain commands", () =>
    `Use /actions to browse commands. Cancel to interrupt an active turn.\n\n${actionNames.join("  ")}\n\n` +
    "/mode [ask|plan|code|review|infer] · /permissions [0|1|2] · /pin KEY · /steer MESSAGE")],
  ["/status", c => c.showStatus()],
  ["/history", c => c.showHistory()],
  ["/report", c => c.showSanitizedReport()],
  ["/checkpoints", c => c.checkpoints()],
  ["/fork", (c, arg) => c.fork(arg)],
  ["/context", c => c.showDetail("Model context", () => c.transcript.contextReport())],
  ["/mode", (c, arg) => c.modes(arg)],
  ["/summary", c => c.showDetail("Turn summary", () => {
    const latest = c.transcript.latestTurn();
    const work = latest?.work ?? c.transcript.pausedWork();
    return [latest && `${latest.status} · ${latest.reason}`, ...(work ? workLines(work) : [])]
      .filter(Boolean).join("\n") || "No finished turn in the loaded transcript.";
  })],
  ["/models", c => c.models()],
  ["/permissions", (c, arg) => c.permissions(arg)],
  ["/permit", c => c.permit()],
  ["/skill", (c, arg) => c.skills(arg)],
  ["/auto", c => c.setPin()],
  ["/pin", (c, arg) => {
    if (!arg || !/^[\w-]{1,48}$/.test(arg)) throw new Error("Use /pin KEY.");
    c.setPin(arg);
  }],
  ["/sessions", c => c.sessions()],
  ["/resume", c => c.resume()],
  ["/recover", c => c.recovery()],
  ["/continue", c => c.continuePartial()],
  ["/steer", (c, arg) => c.steer(arg ?? "")],
  ["/tools", c => c.tools(false)],
  ["/changes", c => c.tools(true)],
  ["/diff", c => c.latestDiff()],
  ["/verify", c => c.verification()],
  ["/scripts", (c, arg) => c.scripts(arg ?? ".")],
  ["/go", c => c.go()],
  ["/drop", c => c.drop()],
  ["/config", c => c.showDetail("Configuration", () =>
    `Profile: ${c.client?.kind ?? "not loaded"}\nWorkspace: ${c.workspace}\n` +
    "Use /models to find local or configured models; startup does not contact providers.")],
  ["/profile", (c, arg) => {
    if (!arg) return c.profiles();
    if (arg === "personal" || arg === "work") return c.bind(arg);
    throw new Error("Use /profile, /profile personal or /profile work.");
  }],
]);

export const actionNames = [...actions.keys()];
const argumentRequired = new Set(["/pin", "/steer"]);
const argumentsAllowed = new Set(["/fork", "/mode", "/permissions", "/skill", "/pin", "/steer", "/scripts", "/profile"]);
const whileActive = new Set(["/status", "/steer"]);

export function runAction(c: Conversation, input: string) {
  const [name, ...parts] = input.trim().split(/\s+/);
  const arg = input.trim().slice(name.length).trim() || undefined;
  const action = actions.get(name);
  if (!action) throw new Error("Unknown Vain command. See /help.");
  if (c.decision) throw new Error("Resolve or cancel the pending permission request first.");
  if (c.submissionPending && !whileActive.has(name)) throw new Error("Wait for the current operation.");
  if (arg && (!argumentsAllowed.has(name) || parts.length > 1 && name !== "/steer" && name !== "/scripts")) {
    throw new Error("Unexpected slash-command arguments. See /help.");
  }
  return action(c, arg);
}
