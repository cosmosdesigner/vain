import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDailyConfig } from "../build/host/daily-config.js";
import { openDailyApplication } from "../build/host/daily-application.js";

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-config-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), state = join(root, "state");
  await mkdir(workspace);
  await mkdir(state, { mode: 0o700 });
  return { workspace, state };
}

const model = (overrides) => ({
  key: "fixture", runtime: "ollama", model: "fixture:latest", evidence: "synthetic",
  tested: ["read"], contextTokens: 32768, reserveTokens: 2048, ...overrides,
});

const load = async (t, think) => {
  const { workspace, state } = await fixture(t);
  await writeFile(join(state, "config.json"), JSON.stringify({ models: [model({ think })] }));
  return openDailyConfig(state, workspace);
};

test("strict schema permits empty tested arrays only for chat-only OpenAI models", async (t) => {
  const { workspace, state } = await fixture(t);
  const check = async (overrides) => {
    await writeFile(join(state, "config.json"), JSON.stringify({ models: [model(overrides)] }));
    return openDailyConfig(state, workspace);
  };
  const chat = { runtime: "openai", chatOnly: true, tested: [] };
  await check(chat);
  await check({ runtime: "openai", tested: ["read"] });
  for (const invalid of [{ ...chat, tested: ["read"] }, { ...chat, tested: "read" },
    { ...chat, runtime: "ollama" }, { runtime: "openai", tested: [] }, { tested: [] }]) {
    await assert.rejects(check(invalid), /Invalid Vain config/);
  }
});

test("the config schema accepts boolean and string think values without length limits", async (t) => {
  for (const [label, think] of [["true", true], ["false", false], ["high", "high"], ["empty", ""], ["long", "x".repeat(33)]]) {
    const { config } = await load(t, think);
    assert.equal(config.models[0].think, think, `think=${label} must be preserved`);
  }
});

test("the config schema rejects non-boolean, non-string think values", async (t) => {
  for (const [label, think] of [["number", 1], ["array", [true]], ["object", { type: "high" }], ["null", null], ["float", 1.5]]) {
    await assert.rejects(load(t, think), /Invalid Vain config\.json/, `think=${label} must be rejected`);
  }
});

test("the config schema accepts a model without a think field", async (t) => {
  const { config } = await load(t, undefined);
  assert.equal(config.models[0].think, undefined);
});

test("turn budget config distinguishes wall and active deadlines and validates the new limits", async (t) => {
  const { workspace, state } = await fixture(t);
  const load = async (turnBudget) => {
    await writeFile(join(state, "config.json"), JSON.stringify({ models: [], turnBudget }));
    return (await openDailyConfig(state, workspace)).config.turnBudget;
  };
  for (const budget of [
    { timeoutMs: 180000, modelRounds: 32 },
    { maxActiveMs: 1800000, providerIdleMs: 2000, toolTimeoutMs: 60000, commandTimeoutMs: 120000, maxStagnantRounds: 4 },
  ]) assert.deepEqual(await load(budget), budget);
  for (const budget of [
    { timeoutMs: 1000, maxActiveMs: 1000 }, { providerIdleMs: 0 },
    { maxStagnantRounds: 21 }, { toolTimeoutMs: 900001 }, { commandTimeoutMs: 5.2 },
  ]) await assert.rejects(load(budget), /Invalid Vain config/);
});

const frames = (...events) => new Response(events.map((event) => JSON.stringify(event)).join("\n") + "\n");

// Offline transport: reports the configured model as installed, then captures the chat payload.
function offline(state, bodies) {
  return async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, "http://127.0.0.1:11434");
    if (url.pathname === "/api/tags") return Response.json({ models: state.installed });
    assert.equal(url.pathname, "/api/chat");
    bodies.push(JSON.parse(init.body));
    return frames({ message: { content: "ok" }, done: true });
  };
}

test("a configured think value reaches the Ollama request body through the application", async (t) => {
  const { workspace, state } = await fixture(t);
  const installed = [{ name: "fixture:latest" }];
  await writeFile(join(state, "config.json"), JSON.stringify({ models: [model({ think: "high" })] }));
  const bodies = [];
  t.mock.method(globalThis, "fetch", offline({ installed }, bodies));
  const daily = await openDailyApplication(workspace, state, "personal");
  try {
    const result = await daily.client.run({ instruction: "Read the fixture." }, undefined, "fixture", AbortSignal.timeout(10000), () => {});
    assert.equal(result.status, "completed");
  } finally {
    await daily.client.close();
  }
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].think, "high");
  assert.equal(bodies[0].stream, true);
  assert.ok(Array.isArray(bodies[0].messages));
});

test("an absent think field is omitted from the Ollama request body", async (t) => {
  const { workspace, state } = await fixture(t);
  const installed = [{ name: "fixture:latest" }];
  await writeFile(join(state, "config.json"), JSON.stringify({ models: [model({})] }));
  const bodies = [];
  t.mock.method(globalThis, "fetch", offline({ installed }, bodies));
  const daily = await openDailyApplication(workspace, state, "personal");
  try {
    await daily.client.run({ instruction: "Read the fixture." }, undefined, "fixture", AbortSignal.timeout(10000), () => {});
  } finally {
    await daily.client.close();
  }
  assert.equal(bodies.length, 1);
  assert.equal("think" in bodies[0], false);
});
