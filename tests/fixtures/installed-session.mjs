import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const [build, workspace, directory, action] = process.argv.slice(2);
const load = name => import(new URL(name, pathToFileURL(`${build}/`)).href);
const { openDailyConfig } = await load("host/daily-config.js");
const { createCodingApplication } = await load("host/coding-application.js");
const { ScriptedProvider } = await load("providers/scripted-provider.js");
const { database } = await openDailyConfig(directory, workspace);
const model = "fixture";
const app = await createCodingApplication({ workspace, database, profile: { kind: "work", commands: "disabled" },
  modelBudgets: { [model]: { contextTokens: 16000, reserveTokens: 1000 } },
  provider: new ScriptedProvider([[{ type: "delta", content: "release session sentinel" }, { type: "complete" }]]) });
try {
  if (action === "write") {
    const outcome = await app.runTurn({ instruction: "Confirm the release session.", model, sessionId: "release-session" });
    assert.equal(outcome.status, "completed");
  } else assert.equal(action, "read");
  assert.match(JSON.stringify(await app.readHistory("release-session")), /release session sentinel/);
} finally { app.close(); }
