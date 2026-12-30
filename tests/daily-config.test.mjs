import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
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

test("the config schema accepts an OpenRouter model and profile key without endpoint overrides", async (t) => {
  const { workspace, state } = await fixture(t);
  const load = async (config) => {
    await writeFile(join(state, "config.json"), JSON.stringify(config));
    return openDailyConfig(state, workspace);
  };
  const remote = { key: "remote", runtime: "openrouter", model: "openai/gpt-4o-mini", evidence: "synthetic",
    tested: ["read"], contextTokens: 128000, reserveTokens: 4096 };
  const opened = await load({ models: [remote],
    profiles: { personal: { allowRemoteInference: true, openRouterApiKey: "sk-or-v1-REPLACE_ME" } } });
  assert.equal(opened.config.models[0].runtime, "openrouter");
  assert.equal(opened.config.profiles.personal.openRouterApiKey, "sk-or-v1-REPLACE_ME");
  await load({ models: [remote], profiles: { work: { openRouterApiKey: "sk-or-v1-REPLACE_ME" } } });
  // An OpenRouter entry takes a fixed origin and keeps chat-only gating OpenAI-only.
  await assert.rejects(load({ models: [{ ...remote, endpoint: "https://openrouter.ai/api/v1" }] }), /Invalid provider origin/);
  await assert.rejects(load({ models: [{ ...remote, chatOnly: true }] }), /Invalid Vain config/);
  // Function tools are user-enabled for OpenRouter entries without tested capabilities.
  await load({ models: [{ ...remote, functionTools: true, tested: [] }] });
  await assert.rejects(load({ models: [{ ...remote, functionTools: true }] }), /Invalid Vain config/);
  await assert.rejects(load({ models: [remote],
    profiles: { personal: { openRouterApiKey: "not-an-openrouter-key" } } }), /Invalid Vain config/);
});

test("an OpenRouter model without a profile key is listed as unavailable", async (t) => {
  const { workspace, state } = await fixture(t);
  await writeFile(join(state, "config.json"), JSON.stringify({
    models: [{ key: "remote", runtime: "openrouter", model: "openai/gpt-4o-mini", evidence: "synthetic",
      tested: ["read"], contextTokens: 128000, reserveTokens: 4096 }],
    profiles: { personal: { allowRemoteInference: true } },
  }));
  const daily = await openDailyApplication(workspace, state, "personal");
  t.after(() => daily.client.close());
  const options = await daily.client.models(new AbortController().signal);
  assert.equal(options.length, 1);
  assert.equal(options[0].reason, "configure an OpenRouter API key in the active profile");
});

test("an OpenRouter model runs an approved remote turn with the profile API key", async (t) => {
  const { workspace, state } = await fixture(t);
  await writeFile(join(state, "config.json"), JSON.stringify({
    models: [{ key: "remote", runtime: "openrouter", model: "openai/gpt-4o-mini", evidence: "synthetic",
      tested: ["read", "edit", "run"], contextTokens: 128000, reserveTokens: 4096 }],
    profiles: { personal: { allowRemoteInference: true, openRouterApiKey: "sk-or-v1-REPLACE_ME" } },
  }));
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    requests.push({ method: init?.method ?? "GET", path: url.pathname, authorization: init?.headers?.authorization });
    if (url.pathname === "/api/v1/models") return Response.json({ data: [{ id: "openai/gpt-4o-mini" }] });
    return new Response(
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n' +
      'data: {"usage":{"prompt_tokens":3,"completion_tokens":1}}\n' +
      'data: [DONE]\n');
  });
  const daily = await openDailyApplication(workspace, state, "personal");
  try {
    const result = await daily.client.run({ instruction: "Read the fixture.", approve: () => "allow" },
      undefined, "remote", AbortSignal.timeout(10000), () => {});
    assert.equal(result.status, "completed");
  } finally {
    await daily.client.close();
  }
  assert.deepEqual(requests, [
    { method: "GET", path: "/api/v1/models", authorization: "Bearer sk-or-v1-REPLACE_ME" },
    { method: "POST", path: "/api/v1/chat/completions", authorization: "Bearer sk-or-v1-REPLACE_ME" },
  ]);
});

test("saveOpenRouterModel persists function-tools entries and rejects missing flags or duplicates", async (t) => {
  const { workspace, state } = await fixture(t);
  const load = async (profiles) => {
    await writeFile(join(state, "config.json"), JSON.stringify({ models: [], profiles }));
    const opened = await openDailyConfig(state, workspace);
    await opened.bind("personal");
    return opened;
  };
  const remote = { key: "remote", runtime: "openrouter", model: "openai/gpt-4o-mini",
    evidence: "Account discovery; user-set context budget; function tools enabled", tested: [],
    contextTokens: 8192, reserveTokens: 1024, functionTools: true };
  const ready = await load({ personal: { allowRemoteInference: true, openRouterApiKey: "sk-or-v1-REPLACE_ME" } });
  const saved = await ready.saveOpenRouterModel("personal", remote);
  assert.equal(saved.models.length, 1);
  assert.equal(saved.models[0].runtime, "openrouter");
  assert.equal(saved.models[0].functionTools, true);
  assert.deepEqual(saved.models[0].tested, []);
  assert.equal(JSON.parse(await readFile(join(state, "config.json"), "utf8")).models[0].key, "remote");
  await assert.rejects(ready.saveOpenRouterModel("personal", { ...remote, key: "other" }),
    /This OpenRouter model or catalogue key already exists/);
  await assert.rejects(ready.saveOpenRouterModel("personal", { ...remote, key: "wrong", runtime: "openai", model: "gpt-4o-mini" }),
    /must use the openrouter runtime/);
  const noKey = await load({ personal: { allowRemoteInference: true } });
  await assert.rejects(noKey.saveOpenRouterModel("personal", remote), /Enable remote inference and configure an OpenRouter API key/);
  const noRemote = await load({ personal: { openRouterApiKey: "sk-or-v1-REPLACE_ME" } });
  await assert.rejects(noRemote.saveOpenRouterModel("personal", remote), /Enable remote inference and configure an OpenRouter API key/);
});
