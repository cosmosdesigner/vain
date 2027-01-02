import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createCodingApplication } from "../build/host/coding-application.js";
import { SqliteSessionStore } from "../build/host/sqlite-session-store.js";
import { ScriptedProvider } from "../build/providers/scripted-provider.js";
import { Conversation } from "../build/terminal/conversation.js";

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-settings-")));
  const workspace = join(root, "workspace");
  const state = join(root, "state");
  await Promise.all([mkdir(workspace), mkdir(state, { mode: 0o700 })]);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { workspace: await realpath(workspace), state, database: join(root, "sessions.sqlite") };
}

function openStore(paths) {
  return new SqliteSessionStore(paths.database, { workspace: paths.workspace, profile: "personal" });
}

test("session settings round-trip and survive reopening the same database", async (t) => {
  const paths = await fixture(t);
  const store = openStore(paths);
  try {
    await store.withWriter("kept", true, async () => {});
    assert.deepEqual(await store.readSessionSettings("kept"), {});
    await store.saveSessionSettings("kept", { mode: "plan", permissionTier: 1, pin: "my-key" });
    assert.deepEqual(await store.readSessionSettings("kept"), { mode: "plan", permissionTier: 1, pin: "my-key" });
  } finally { store.close(); }

  const reopened = openStore(paths);
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.readSessionSettings("kept"), { mode: "plan", permissionTier: 1, pin: "my-key" });
});

test("absent settings columns read back as missing keys, not defaults", async (t) => {
  const paths = await fixture(t);
  const store = openStore(paths);
  t.after(() => store.close());
  await store.withWriter("tier-only", true, async () => {});
  await store.withWriter("mode-only", true, async () => {});
  await store.saveSessionSettings("tier-only", { permissionTier: 0 });
  assert.deepEqual(await store.readSessionSettings("tier-only"), { permissionTier: 0 });
  // Saving one field clears the others: absent means NULL, not remembered.
  await store.saveSessionSettings("mode-only", { mode: "ask" });
  assert.deepEqual(await store.readSessionSettings("mode-only"), { mode: "ask" });
  await store.saveSessionSettings("tier-only", { mode: "review" });
  assert.deepEqual(await store.readSessionSettings("tier-only"), { mode: "review" });
  await store.saveSessionSettings("tier-only", {});
  assert.deepEqual(await store.readSessionSettings("tier-only"), {});
});

test("invalid settings values, IDs and unknown sessions are rejected", async (t) => {
  const paths = await fixture(t);
  const store = openStore(paths);
  t.after(() => store.close());
  await store.withWriter("live", true, async () => {});
  await assert.rejects(store.saveSessionSettings("live", { permissionTier: 3 }), /Invalid session permission tier/);
  await assert.rejects(store.saveSessionSettings("live", { permissionTier: -1 }), /Invalid session permission tier/);
  await assert.rejects(store.saveSessionSettings("live", { mode: "sudo" }), /Invalid session mode/);
  await assert.rejects(store.saveSessionSettings("live", { pin: 42 }), /Invalid session pin/);
  await assert.rejects(store.saveSessionSettings("live", { pin: null }), /Invalid session pin/);
  await assert.rejects(store.saveSessionSettings(" "), /Invalid session ID/);
  await assert.rejects(store.saveSessionSettings("no-such-session", {}), /Session not found in this workspace and profile/);
  await assert.rejects(store.readSessionSettings("no-such-session"), /Session not found in this workspace and profile/);
  await assert.rejects(store.readSessionSettings("\0"), /Invalid session ID/);
  assert.deepEqual(await store.readSessionSettings("live"), {});
});

test("reads drop unrecognized or empty stored values instead of returning them", async (t) => {
  const paths = await fixture(t);
  const store = openStore(paths);
  t.after(() => store.close());
  await store.withWriter("tampered", true, async () => {});
  const db = new DatabaseSync(paths.database);
  try {
    db.prepare("UPDATE sessions SET mode = ?, permission_tier = ?, pin = ? WHERE id = ?")
      .run("weird", 9, "", "tampered");
  } finally { db.close(); }
  assert.deepEqual(await store.readSessionSettings("tampered"), {});
});

test("a version-2 database is upgraded in place with the settings columns", async (t) => {
  const paths = await fixture(t);
  const legacy = new DatabaseSync(paths.database);
  try {
    legacy.exec("CREATE TABLE sessions (workspace TEXT NOT NULL, profile TEXT NOT NULL, id TEXT NOT NULL, " +
      "PRIMARY KEY (workspace, profile, id)) STRICT");
    legacy.exec("PRAGMA user_version = 2");
    legacy.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run(paths.workspace, "personal", "legacy");
  } finally { legacy.close(); }
  chmodSync(paths.database, 0o600);

  const store = openStore(paths);
  try {
    assert.deepEqual(await store.readSessionSettings("legacy"), {});
    await store.saveSessionSettings("legacy", { mode: "review", permissionTier: 0 });
    assert.deepEqual(await store.readSessionSettings("legacy"), { mode: "review", permissionTier: 0 });
  } finally { store.close(); }
  const reopened = openStore(paths);
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.readSessionSettings("legacy"), { mode: "review", permissionTier: 0 });
});

test("the coding application exposes durable settings and rejects non-durable access", async (t) => {
  const paths = await fixture(t);
  const app = await createCodingApplication({ workspace: paths.workspace, database: paths.database,
    profile: { kind: "local", approveWrites: true }, provider: new ScriptedProvider([]) });
  const volatile = await createCodingApplication({ workspace: paths.workspace,
    profile: { kind: "local", approveWrites: true }, provider: new ScriptedProvider([]) });
  t.after(() => volatile.close());
  let sessionId;
  try {
    sessionId = await app.createSession();
    await app.saveSessionSettings(sessionId, { mode: "code", permissionTier: 1, pin: "cfg-key" });
    assert.deepEqual(await app.readSessionSettings(sessionId), { mode: "code", permissionTier: 1, pin: "cfg-key" });
    await assert.rejects(app.saveSessionSettings(sessionId, { permissionTier: 7 }), /Invalid session permission tier/);
    await assert.rejects(app.readSessionSettings("absent"), /Session not found in this workspace and profile/);
    // Like the existing durable-only operations, these throw synchronously in non-durable mode.
    assert.throws(() => volatile.readSessionSettings(sessionId), /Configure a session database for durable session operations/);
    assert.throws(() => volatile.saveSessionSettings(sessionId, {}), /Configure a session database for durable session operations/);
  } finally { app.close(); }

  const reopened = await createCodingApplication({ workspace: paths.workspace, database: paths.database,
    profile: { kind: "local", approveWrites: true }, provider: new ScriptedProvider([]) });
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.readSessionSettings(sessionId), { mode: "code", permissionTier: 1, pin: "cfg-key" });
});

function fakeConversation() {
  const saved = [];
  const stored = new Map();
  const ui = new Conversation("/workspace", "/state", "personal");
  ui.opening = Promise.resolve();
  ui.client = {
    inspection: () => ({}),
    historyPage: async () => ({ events: [], before: undefined }),
    orchestration: async () => undefined,
    readSessionSettings: async (id) => {
      if (stored.has(id)) return { ...stored.get(id) };
      throw new Error("Session not found in this workspace and profile");
    },
    saveSessionSettings: async (id, settings) => { stored.set(id, { ...settings }); saved.push([id, settings]); },
    run: async (input, id, pin, signal, routed) => {
      routed({ session: "fresh", model: "fixture", modelId: "fixture", provider: "fake", reason: "Fixture route" });
      return { status: "completed", reason: "final_answer" };
    },
  };
  return { ui, saved, stored };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the first routed submission seeds the current settings into the new session", async () => {
  const { ui, saved } = fakeConversation();
  ui.modes("plan");
  ui.permissions("1");
  ui.setPin("fixture-pin", "Fixture");
  assert.deepEqual(saved, [], "no session exists yet, so nothing was persisted");
  assert.equal(ui.send("Corrige a descricao do modulo de sessoes."), true);
  await settle();
  await ui.running;
  assert.equal(ui.session, "fresh");
  assert.deepEqual(saved, [["fresh", { mode: "plan", permissionTier: 1, pin: "fixture-pin" }]]);
});

test("selectSession restores stored settings and falls back to defaults on failure", async () => {
  const { ui, stored } = fakeConversation();
  stored.set("stored", { mode: "review", permissionTier: 0, pin: "stored-key" });
  ui.mode = "plan";
  ui.tier = 2;
  ui.pin = ui.pinLabel = "stale";
  await ui.selectSession("stored", false);
  assert.equal(ui.mode, "review");
  assert.equal(ui.permissionTier, 0);
  assert.equal(ui.pin, "stored-key");
  assert.equal(ui.pinLabel, undefined);
  assert.equal(ui.session, "stored");

  await ui.selectSession("unavailable", false);
  assert.equal(ui.mode, undefined);
  assert.equal(ui.permissionTier, 2);
  assert.equal(ui.pin, undefined);
  assert.equal(ui.pinLabel, undefined);
});

test("newSession resets mode, tier and pin to the defaults", () => {
  const { ui } = fakeConversation();
  ui.session = "previous";
  ui.modes("code");
  ui.permissions("0");
  ui.setPin("previous-pin", "label");
  ui.activeMode = "code";
  ui.newSession();
  assert.equal(ui.session, undefined);
  assert.equal(ui.mode, undefined);
  assert.equal(ui.activeMode, undefined);
  assert.equal(ui.permissionTier, 2);
  assert.equal(ui.pin, undefined);
  assert.equal(ui.pinLabel, undefined);
});

test("mode, permission and pin changes are persisted for the open session", async () => {
  const { ui, saved } = fakeConversation();
  ui.session = "open";
  ui.modes("plan");
  ui.permissions("1");
  ui.setPin("chosen-key", "Chosen");
  assert.deepEqual(saved, [
    ["open", { mode: "plan", permissionTier: 2, pin: undefined }],
    ["open", { mode: "plan", permissionTier: 1, pin: undefined }],
    ["open", { mode: "plan", permissionTier: 1, pin: "chosen-key" }],
  ]);
});
