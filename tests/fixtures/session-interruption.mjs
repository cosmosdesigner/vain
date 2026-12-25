import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { createCodingApplication } from "../../build/host/coding-application.js";
import { ScriptedProvider } from "../../build/providers/scripted-provider.js";

const [scenario, root, database, sessionId] = process.argv.slice(2);
const workspace = realpathSync(root);
const original = "agent-before\nuser note\n";
const hash = createHash("sha256").update(original).digest("hex");
const args = scenario === "create-linked"
  ? { path: "created.txt", expectedHash: null, oldText: "", newText: "created once\n" }
  : { path: "note.txt", expectedHash: hash, oldText: "agent-before", newText: "agent-after" };
const commandArgs = { command: "node", args: ["-e", "require('node:fs').appendFileSync('effects.txt', 'once\\n')"] };
const command = ["before-call", "approved-before-call", "after-command", "after-command-batch", "hold-writer"].includes(scenario);
const events = [
  { type: "tool-call", name: command ? "run" : "patch", callId: "original-call",
    argumentsRaw: JSON.stringify(command ? commandArgs : args) },
];
if (scenario === "after-command-batch") events.push({
  type: "tool-call", name: "run", callId: "dependent-call",
  argumentsRaw: JSON.stringify({ command: "node", args: ["-e", `
    const fs = require('node:fs');
    const contents = fs.readFileSync('effects.txt', 'utf8');
    if (contents !== 'once\\nonce\\n') process.exit(9);
    fs.writeFileSync('dependent.txt', contents);
  `] }),
});
const provider = new ScriptedProvider([[...events, { type: "complete" }]]);
const app = await createCodingApplication({ workspace, database, provider, profile: { kind: "personal" },
  modelBudgets: { fixture: { contextTokens: 16000, reserveTokens: 1000 } } });

const kill = () => process.kill(process.pid, "SIGKILL");
if (scenario === "during-write") {
  const write = fs.writeFileSync;
  fs.writeFileSync = (fd, bytes, ...rest) => {
    if (typeof fd === "number" && Buffer.isBuffer(bytes)) {
      write(fd, bytes.subarray(0, 4));
      kill(); // Partial staging file, before fchmod and before replacing the workspace file.
    } else write(fd, bytes, ...rest);
  };
  syncBuiltinESMExports();
} else if (scenario === "after-rename") {
  const rename = fs.renameSync;
  fs.renameSync = (...args) => { rename(...args); kill(); };
  syncBuiltinESMExports();
} else if (scenario === "create-linked") {
  const link = fs.linkSync;
  fs.linkSync = (...args) => { link(...args); kill(); };
  syncBuiltinESMExports();
} else if (scenario === "after-command" || scenario === "after-command-batch") {
  const append = app.store.appendEvents.bind(app.store);
  app.store.appendEvents = async (session, turn, events) => {
    for (const { type, data } of events) if (type === "tool-result" && JSON.parse(data.result).exitCode === 0) kill();
    return append(session, turn, events);
  };
}
await app.runTurn({
  sessionId, model: "fixture", instruction: "Only change the agent line. Preserve my user note; no cloud transfer.",
  onEvent({ type, data }) {
    if (scenario === "approved-before-call" && type === "approval" && data.decision === "allow") kill();
  },
  approve() {
    if (scenario === "before-call") kill(); // The pending approval is committed, no intent exists.
    if (scenario === "hold-writer") {
      return new Promise((resolve) => {
        process.once("message", () => { process.disconnect(); resolve("deny"); });
        process.send("locked");
      });
    }
    return "allow";
  },
});
app.close();
