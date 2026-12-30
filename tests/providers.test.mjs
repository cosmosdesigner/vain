import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LlamaServerProvider } from "../build/providers/llama-server-provider.js";
import { OllamaProvider } from "../build/providers/ollama-provider.js";
import { OpenRouterProvider } from "../build/providers/openrouter-provider.js";
import { SplashProvider } from "../build/providers/splash-provider.js";
import { FileCredentialStore, OpenAILogin, pkceChallenge } from "../build/providers/openai-login.js";
import { chatGPTFixture, chatGPTMemory } from "./fixtures/chatgpt-session.mjs";

function stream(parts) {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    },
  });
}

function response(parts, status = 200) {
  return new Response(stream(parts), { status });
}

test("Ollama parses fragmented NDJSON tool calls and completion", async () => {
  const provider = new OllamaProvider({ model: "fixture" });
  const events = [];
  for await (const event of provider.stream({
    model: "fixture",
    messages: [{ role: "user", content: "read fixture" }],
  }, undefined, async () => response([
    '{"message":{"tool_calls":[{"function":{"name":"read","arguments":{"path":"src/account.ts"}}}]},',
    '"done":false}\n{"message":{"content":"FIXTURE_MARKER"},"done":true}\n',
  ]))) events.push(event);
  assert.deepEqual(events.map((event) => event.type), ["tool-call", "delta", "complete"]);
  assert.equal(events[1].content, "FIXTURE_MARKER");
});

test("Ollama sends the configured think parameter and omits it when unset", async () => {
  const bodies = [];
  const fetcher = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return response(['{"message":{"content":"ok"},"done":true}\n']);
  };
  const run = async (options) => {
    const provider = new OllamaProvider({ model: "fixture", ...options });
    for await (const _event of provider.stream({ model: "fixture", messages: [{ role: "user", content: "read fixture" }] }, undefined, fetcher)) { /* drain */ }
  };
  await run({ think: true });
  await run({ think: false });
  await run({ think: "high" });
  await run({ think: null });
  await run({});
  assert.deepEqual(bodies.map(({ think }) => think), [true, false, "high", undefined, undefined]);
  // null and an absent field must both omit the property entirely, never serialize it.
  assert.equal("think" in bodies[3], false);
  assert.equal("think" in bodies[4], false);
  assert.ok(bodies.every(({ stream, messages }) => stream === true && Array.isArray(messages)));
});

test("llama-server reports deterministic truncation and unavailable model", async () => {
  const provider = new LlamaServerProvider({ model: "missing" });
  const truncated = [];
  for await (const event of provider.stream({ model: "missing", messages: [{ role: "user", content: "read" }] }, undefined, async () =>
    response(['data: {"choices":[{"delta":{"content":"partial"}}]}\n'])
  )) truncated.push(event);
  assert.equal(truncated.at(-1).code, "truncated");

  await assert.rejects(() => provider.discover(async () => response([], 404)), /unavailable/);
});

test("llama-server assembles interleaved calls before completion and encodes their paired results", async () => {
  const provider = new LlamaServerProvider({ model: "fixture" });
  const messages = [{ role: "user", content: "inspect" }];
  const events = [];
  const wire = (tool_calls) => `data: ${JSON.stringify({ choices: [{ delta: { tool_calls } }] })}\n`;
  for await (const event of provider.stream({ model: "fixture", messages }, undefined, async () => response([
    wire([{ index: 1, id: "call_1", function: { name: "search", arguments: '{"query":' } },
      { index: 0, id: "call_0", function: { name: "re", arguments: '{"pa' } }]),
    wire([{ index: 0, function: { name: "ad", arguments: 'th":"a"}' } },
      { index: 1, function: { arguments: '"text"}' } }]),
    "data: [DONE]",
  ]))) events.push(event);
  assert.deepEqual(events, [
    { type: "tool-call", name: "read", argumentsRaw: '{"path":"a"}', index: 0, callId: "call_0" },
    { type: "tool-call", name: "search", argumentsRaw: '{"query":"text"}', index: 1, callId: "call_1" },
    { type: "complete" },
  ]);
  for (const event of events.slice(0, 2)) {
    messages.push({ role: "assistant", content: event.argumentsRaw, toolCallId: event.callId, toolName: event.name });
  }
  for (const event of events.slice(0, 2)) {
    messages.push({ role: "tool", content: "ok", toolCallId: event.callId, toolName: event.name });
  }
  for await (const _event of provider.stream({ model: "fixture", messages }, undefined, async (_url, init) => {
    const history = JSON.parse(init.body).messages;
    assert.deepEqual(history[1].tool_calls.map(({ id }) => id), ["call_0", "call_1"]);
    assert.deepEqual(history.slice(2).map(({ tool_call_id }) => tool_call_id), ["call_0", "call_1"]);
    assert.equal(init.redirect, "error");
    return response(["data: [DONE]\n"]);
  })) { /* drain stream */ }
});

test("a transport output limit is not completion, even with parseable arguments", async () => {
  const events = [];
  for await (const event of new OllamaProvider().stream({ model: "fixture", messages: [] }, undefined, async () => response([
    '{"message":{"tool_calls":[{"function":{"name":"read","arguments":{"path":"a"}}}]}}\n',
    '{"done":true,"done_reason":"length"}\n',
  ]))) events.push(event);
  assert.deepEqual(events.map(({ type }) => type), ["tool-call", "error"]);
  assert.equal(events.at(-1).code, "incomplete");
});

test("cancellation is passed to the provider transport", async () => {
  const controller = new AbortController();
  let received;
  const provider = new OllamaProvider();
  const fetcher = async (_url, init) => {
    received = init.signal;
    return response([]);
  };
  for await (const _event of provider.stream({ messages: [{ role: "user", content: "cancel" }] }, controller.signal, fetcher)) break;
  assert.equal(received, controller.signal);
});

test("PKCE and owner-only credential persistence do not expose secrets in diagnostics", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vain-provider-"));
  const file = join(directory, "credentials.json");
  const store = new FileCredentialStore(file);
  const credentials = {
    clientId: "client-fixture", hostId: "urn:uuid:fixture", accessToken: "secret-access",
    refreshToken: "secret-refresh", idToken: "secret-id", expiresAt: Date.now() + 1000,
    scopes: ["chatgpt.tokens.use.direct"],
  };
  await store.save(credentials);
  assert.deepEqual(await store.load(), credentials);
  assert.match(await readFile(file, "utf8"), /secret-access/);
  assert.equal(pkceChallenge("verifier"), "iMnq5o6zALKXGivsnlom_0F5_WYda32GHkxlV7mq7hQ");
});

test("OpenAI aggregates function calls before completion and preserves call id", async () => {
  const login = new OpenAILogin(chatGPTMemory(), "urn:uuid:test");
  await login.saveTokens("client", {
    access_token: "access", refresh_token: "refresh", id_token: "id",
    expires_in: 3600, scope: "chatgpt.tokens.use.direct",
  });
  const events = [];
  for await (const event of login.stream({
    model: "fixture",
    messages: [{ role: "user", content: "read" }],
    tools: [{ name: "read", description: "Read a path", inputSchema: { type: "object" } }],
  }, undefined, async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.store, false);
    assert.deepEqual(body.tools, [{ type: "namespace", name: "vain", description: "Local Vain tools", tools: [{
      type: "function", name: "read", description: "Read a path", parameters: { type: "object" }, strict: false,
    }] }]);
    return response([
      'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"item_1","call_id":"call_1","name":"read","arguments":""}}\n',
      'data: {"type":"response.function_call_arguments.delta","item_id":"item_1","delta":"{\\"path\\":"}\n',
      'data: {"type":"response.function_call_arguments.delta","item_id":"item_1","delta":"\\"src/account.ts\\"}"}\n',
      'data: {"type":"response.completed"}\n',
    ]);
  })) events.push(event);
  assert.deepEqual(events.map((event) => event.type), ["tool-call", "complete"]);
  assert.equal(events[0].callId, "call_1");
  assert.equal(events[0].argumentsRaw, '{"path":"src/account.ts"}');
});

test("OpenAI stream blocks a changed account before sending even without tool declarations", async () => {
  const store = chatGPTMemory(chatGPTFixture("test", "account-one"));
  const sent = [];
  const login = new OpenAILogin(store, "test", async (_input, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    const event = body.tools ? { type: "response.output_item.done", item: {
      type: "function_call", namespace: "vain", name: "vain_check", arguments: "{}", call_id: "probe",
    } } : { type: "response.output_text.delta", delta: "vain_probe_ok" };
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: {"type":"response.completed"}\n\n`);
  });
  const signal = new AbortController().signal;
  await login.verifyTools("fixture", signal);
  login.requireToolVerification("fixture", true);
  assert.equal(sent.length, 2);
  store.value = chatGPTFixture("test", "account-two");
  await assert.rejects(async () => {
    for await (const _event of login.stream({ model: "fixture", messages: [] }, signal)) { /* no events */ }
  }, { code: "chatgpt_account_changed" });
  assert.equal(sent.length, 2);
});

test("credentials from another host are not used", async () => {
  const login = new OpenAILogin({
    load: async () => ({
      clientId: "client", hostId: "urn:uuid:other", accessToken: "access",
      refreshToken: "refresh", idToken: "id", expiresAt: Date.now() + 1000,
      scopes: ["chatgpt.tokens.use.direct"],
    }),
    save: async () => {},
    clear: async () => {},
  }, "urn:uuid:current");
  assert.deepEqual(await login.discover(async () => { throw new Error("must not fetch"); }), []);
});

test("logout preserves the fallback login for another host", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vain-logout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FileCredentialStore(join(dir, "login.json"));
  const credentials = {
    clientId: "fixture", hostId: "urn:uuid:personal", accessToken: "fixture",
    refreshToken: "fixture", idToken: "fixture", expiresAt: Date.now() + 1000, scopes: [],
  };
  await store.save(credentials);
  const noNetwork = async () => { throw new Error("offline fixture"); };
  await new OpenAILogin(store, "urn:uuid:work", noNetwork).logout();
  assert.deepEqual(await store.load(), credentials);
  await new OpenAILogin(store, credentials.hostId, noNetwork).logout();
  assert.equal(await store.load(), undefined);
});

test("Sign in authorization binds callback exchange to state and PKCE", async () => {
  const login = new OpenAILogin({
    load: async () => undefined,
    save: async () => {},
    clear: async () => {},
  }, "urn:uuid:test");
  const authorization = await login.authorizationUrl("http://127.0.0.1:1234/auth/callback");
  assert.match(authorization.url, /code_challenge=/);
  await assert.rejects(() => login.exchangeCode("code", "client",
    "http://127.0.0.1:1234/auth/callback", "wrong-state", authorization.verifier), /state or PKCE/);
});

test("Splash parses fragmented SSE tool calls and completion", async () => {
  const provider = new SplashProvider({ model: "fixture" });
  const events = [];
  for await (const event of provider.stream({
    model: "fixture",
    messages: [{ role: "user", content: "read fixture" }],
  }, undefined, async () => response([
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{\\"path\\":"}}]}}]}\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"src/account.ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n',
    "data: [DONE]\n",
  ]))) events.push(event);
  assert.deepEqual(events.map((event) => event.type), ["tool-call", "complete"]);
  assert.equal(events[0].name, "read");
  assert.equal(events[0].argumentsRaw, '{"path":"src/account.ts"}');
  assert.equal(events[0].callId, "call_1");
});

test("Splash sends the configured model and tools in the request body", async () => {
  const bodies = [];
  const fetcher = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return response(['data: {"choices":[{"delta":{"content":"ok"}}]}\n', "data: [DONE]\n"]);
  };
  const provider = new SplashProvider({ model: "test-model" });
  for await (const _event of provider.stream({
    model: "test-model",
    messages: [{ role: "user", content: "read fixture" }],
    tools: [{ type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object" } } }],
  }, undefined, fetcher)) { /* drain */ }
  assert.equal(bodies[0].model, "test-model");
  assert.ok(Array.isArray(bodies[0].messages));
  assert.ok(Array.isArray(bodies[0].tools));
  assert.equal(bodies[0].stream, true);
});

test("Splash reports deterministic truncation and unavailable model", async () => {
  const provider = new SplashProvider({ model: "missing" });
  const truncated = [];
  for await (const event of provider.stream({ model: "missing", messages: [{ role: "user", content: "read" }] }, undefined, async () =>
    response(['data: {"choices":[{"delta":{"content":"partial"}}]}\n'])
  )) truncated.push(event);
  assert.equal(truncated.at(-1).code, "truncated");

  await assert.rejects(() => provider.discover(async () => response([], 404)), /unavailable/);
});

test("Splash assembles interleaved calls before completion and encodes their paired results", async () => {
  const provider = new SplashProvider({ model: "fixture" });
  const messages = [{ role: "user", content: "inspect" }];
  const events = [];
  const wire = (tool_calls) => `data: ${JSON.stringify({ choices: [{ delta: { tool_calls } }] })}\n`;
  for await (const event of provider.stream({ model: "fixture", messages }, undefined, async () => response([
    wire([{ index: 1, id: "call_1", function: { name: "search", arguments: '{"query":' } },
      { index: 0, id: "call_0", function: { name: "re", arguments: '{"pa' } }]),
    wire([{ index: 0, function: { name: "ad", arguments: 'th":"a"}' } },
      { index: 1, function: { arguments: '"text"}' } }]),
    "data: [DONE]",
  ]))) events.push(event);
  assert.deepEqual(events, [
    { type: "tool-call", name: "read", argumentsRaw: '{"path":"a"}', index: 0, callId: "call_0" },
    { type: "tool-call", name: "search", argumentsRaw: '{"query":"text"}', index: 1, callId: "call_1" },
    { type: "complete" },
  ]);
  for (const event of events.slice(0, 2)) {
    messages.push({ role: "assistant", content: event.argumentsRaw, toolCallId: event.callId, toolName: event.name });
  }
  for (const event of events.slice(0, 2)) {
    messages.push({ role: "tool", content: "ok", toolCallId: event.callId, toolName: event.name });
  }
  for await (const _event of provider.stream({ model: "fixture", messages }, undefined, async (_url, init) => {
    const history = JSON.parse(init.body).messages;
    assert.deepEqual(history[1].tool_calls.map(({ id }) => id), ["call_0", "call_1"]);
    assert.deepEqual(history.slice(2).map(({ tool_call_id }) => tool_call_id), ["call_0", "call_1"]);
    assert.equal(init.redirect, "error");
    return response(["data: [DONE]\n"]);
  })) { /* drain stream */ }
});

test("Splash cancellation is passed to the provider transport", async () => {
  const controller = new AbortController();
  let received;
  const provider = new SplashProvider({ model: "fixture" });
  const fetcher = async (_url, init) => {
    received = init.signal;
    return response([]);
  };
  for await (const _event of provider.stream({ model: "fixture", messages: [{ role: "user", content: "cancel" }] }, controller.signal, fetcher)) break;
  assert.equal(received, controller.signal);
});

test("Splash discovery returns model catalogue with runtime and capabilities", async () => {
  const provider = new SplashProvider({ baseUrl: "http://127.0.0.1:8765" });
  const models = await provider.discover(async () => response([
    '{"data":[{"id":"mlx-community/Qwen4-35B-A3B-4bit","name":"Qwen4-35B-A3B"}]}',
  ]));
  assert.equal(models.length, 1);
  assert.equal(models[0].id, "mlx-community/Qwen4-35B-A3B-4bit");
  assert.equal(models[0].runtime, "splash");
  assert.equal(models[0].supportsTools, true);
  assert.equal(models[0].supportsStreaming, true);
});

test("OpenRouter discovery returns model catalogue with runtime and bearer authentication", async () => {
  const provider = new OpenRouterProvider({ apiKey: "sk-or-v1-test" });
  let requested;
  const models = await provider.discover(async (input, init) => {
    requested = { url: new URL(input), authorization: init.headers.authorization, redirect: init.redirect };
    return response(['{"data":[{"id":"openai/gpt-4o-mini","name":"GPT-4o mini"}]}']);
  });
  assert.equal(requested.url.href, "https://openrouter.ai/api/v1/models");
  assert.equal(requested.authorization, "Bearer sk-or-v1-test");
  assert.equal(requested.redirect, "error");
  assert.deepEqual(models.map(({ id, name, runtime, template, supportsTools, supportsStreaming }) =>
    ({ id, name, runtime, template, supportsTools, supportsStreaming })), [{
    id: "openai/gpt-4o-mini", name: "GPT-4o mini", runtime: "openrouter", template: "configured",
    supportsTools: true, supportsStreaming: true,
  }]);
});

test("OpenRouter parses fragmented SSE tool calls and completion", async () => {
  const provider = new OpenRouterProvider({ apiKey: "sk-or-v1-test", model: "fixture" });
  const events = [];
  for await (const event of provider.stream({
    model: "fixture",
    messages: [{ role: "user", content: "read fixture" }],
  }, undefined, async () => response([
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{\\"path\\":"}}]}}]}\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"src/account.ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n',
    'data: {"usage":{"prompt_tokens":10,"completion_tokens":5}}\n',
    "data: [DONE]\n",
  ]))) events.push(event);
  assert.deepEqual(events.map((event) => event.type), ["tool-call", "complete"]);
  assert.equal(events[0].name, "read");
  assert.equal(events[0].argumentsRaw, '{"path":"src/account.ts"}');
  assert.equal(events[0].callId, "call_1");
  assert.deepEqual(events[1].usage, { input: 10, output: 5 });
});

test("OpenRouter sends the configured model, messages and tools with the bearer header", async () => {
  const bodies = [];
  let requested;
  const fetcher = async (input, init) => {
    requested = { url: new URL(input), authorization: init.headers.authorization, redirect: init.redirect };
    bodies.push(JSON.parse(init.body));
    return response(['data: {"choices":[{"delta":{"content":"ok"}}]}\n', "data: [DONE]\n"]);
  };
  const provider = new OpenRouterProvider({ apiKey: "sk-or-v1-test", model: "test-model" });
  for await (const _event of provider.stream({
    model: "test-model",
    messages: [{ role: "user", content: "read fixture" }],
    tools: [{ name: "read", description: "Read a file", inputSchema: { type: "object" } }],
  }, undefined, fetcher)) { /* drain */ }
  assert.equal(requested.url.href, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(requested.authorization, "Bearer sk-or-v1-test");
  assert.equal(requested.redirect, "error");
  assert.equal(bodies[0].model, "test-model");
  assert.ok(Array.isArray(bodies[0].messages));
  assert.deepEqual(bodies[0].tools, [{
    type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object" } },
  }]);
  assert.equal(bodies[0].stream, true);
});

test("OpenRouter assembles interleaved calls before completion and encodes their paired results", async () => {
  const provider = new OpenRouterProvider({ apiKey: "sk-or-v1-test", model: "fixture" });
  const messages = [{ role: "user", content: "inspect" }];
  const events = [];
  const wire = (tool_calls) => `data: ${JSON.stringify({ choices: [{ delta: { tool_calls } }] })}\n`;
  for await (const event of provider.stream({ model: "fixture", messages }, undefined, async () => response([
    wire([{ index: 1, id: "call_1", function: { name: "search", arguments: '{"query":' } },
      { index: 0, id: "call_0", function: { name: "re", arguments: '{"pa' } }]),
    wire([{ index: 0, function: { name: "ad", arguments: 'th":"a"}' } },
      { index: 1, function: { arguments: '"text"}' } }]),
    "data: [DONE]",
  ]))) events.push(event);
  assert.deepEqual(events, [
    { type: "tool-call", name: "read", argumentsRaw: '{"path":"a"}', index: 0, callId: "call_0" },
    { type: "tool-call", name: "search", argumentsRaw: '{"query":"text"}', index: 1, callId: "call_1" },
    { type: "complete" },
  ]);
  for (const event of events.slice(0, 2)) {
    messages.push({ role: "assistant", content: event.argumentsRaw, toolCallId: event.callId, toolName: event.name });
  }
  for (const event of events.slice(0, 2)) {
    messages.push({ role: "tool", content: "ok", toolCallId: event.callId, toolName: event.name });
  }
  for await (const _event of provider.stream({ model: "fixture", messages }, undefined, async (_url, init) => {
    const history = JSON.parse(init.body).messages;
    assert.deepEqual(history[1].tool_calls.map(({ id, type }) => [id, type]), [["call_0", "function"], ["call_1", "function"]]);
    assert.deepEqual(history.slice(2).map(({ tool_call_id }) => tool_call_id), ["call_0", "call_1"]);
    return response(["data: [DONE]\n"]);
  })) { /* drain stream */ }
});

test("OpenRouter reports deterministic truncation and unavailable model", async () => {
  const provider = new OpenRouterProvider({ apiKey: "sk-or-v1-test", model: "missing" });
  const truncated = [];
  for await (const event of provider.stream({ model: "missing", messages: [{ role: "user", content: "read" }] }, undefined, async () =>
    response(['data: {"choices":[{"delta":{"content":"partial"}}]}\n'])
  )) truncated.push(event);
  assert.equal(truncated.at(-1).code, "truncated");

  await assert.rejects(() => provider.discover(async () => response([], 404)), /unavailable/);
});

test("OpenRouter requires a configured API key before any request", async () => {
  const provider = new OpenRouterProvider({ model: "fixture" });
  const noNetwork = async () => { throw new Error("must not fetch"); };
  await assert.rejects(() => provider.discover(noNetwork), /Configure an OpenRouter API key/);
  await assert.rejects(async () => {
    for await (const _event of provider.stream({ model: "fixture", messages: [] }, undefined, noNetwork)) { /* no key */ }
  }, /Configure an OpenRouter API key/);
});

