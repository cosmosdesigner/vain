// Compatibility fixture only, not a previous Vain binary. Never open real state.
import assert from "node:assert/strict";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const [action, workspace, file] = process.argv.slice(2);
const profile = "personal", sessionId = "legacy-v1", turnId = "legacy-turn";
const start = { id: "legacy-start", type: "start", sessionId, turnId,
  data: { workspace: realpathSync(workspace), profile, provider: "ollama-native",
    model: "fixture-auto", instruction: "Resume the v1 compatibility fixture." } };

if (action === "seed") {
  writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  const db = new DatabaseSync(file);
  db.exec(readFileSync(new URL("./session-v1.sql", import.meta.url), "utf8"));
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run(start.data.workspace, profile, sessionId);
  db.prepare("INSERT INTO turns VALUES (1, ?, ?, ?, ?)").run(start.data.workspace, profile, sessionId, turnId);
  db.prepare("INSERT INTO events VALUES (1, 1, ?, ?, ?)").run(start.id, start.type, JSON.stringify(start));
  db.close();
} else if (action === "v1" || action === "v2") {
  const db = new DatabaseSync(file, { readOnly: true });
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, action === "v1" ? 1 : 2);
  const events = db.prepare("SELECT body FROM events ORDER BY seq").all().map(({ body }) => JSON.parse(body));
  assert.deepEqual(events[0], start);
  assert(events.every((event) => event.sessionId === sessionId && event.turnId === turnId));
  if (action === "v1") assert.equal(events.length, 1);
  else assert.equal(events.at(-1)?.data.status, "completed");
  db.close();
} else throw new Error("Usage: legacy-session.mjs seed|v1|v2 WORKSPACE FIXTURE_DB");
