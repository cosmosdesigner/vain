import assert from "node:assert/strict";
import test from "node:test";
import { OpenAILogin } from "../build/providers/openai-login.js";

const hostId = "urn:uuid:synthetic";
const scope = "chatgpt.tokens.use.direct";
const idToken = (payload) => `fixture.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.fixture`;
const record = (sub = "fixture-account", changes = {}) => ({
  clientId: "fixture-client", hostId, accessToken: "fixture-access", refreshToken: "fixture-refresh",
  idToken: idToken({ sub }), expiresAt: Date.now() + 60_000, scopes: [scope], ...changes,
});
const memory = (initial) => ({
  value: initial,
  async load() { return this.value; },
  async save(next) { this.value = next; },
  async clear() { this.value = undefined; },
});
const collect = (login, signal) =>
  Array.fromAsync(login.stream({ model: "fixture-model", messages: [{ role: "user", content: "Synthetic only" }] }, signal));
const sse = (...events) => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
const complete = { type: "response.completed" };

test("local session states and mismatched hosts never call the transport", async () => {
  const store = memory();
  const login = new OpenAILogin(store, hostId, async () => assert.fail("unexpected network call"));
  for (const [value, status, code] of [
    [undefined, "signed-out", "chatgpt_signed_out"],
    [record(undefined, { scopes: [] }), "plan-incompatible", "chatgpt_plan_incompatible"],
    [record(undefined, { hostId: "another-host" }), "account-changed", "chatgpt_account_changed"],
    [{ hostId }, "credential-unavailable", "chatgpt_credential_unavailable"],
  ]) {
    store.value = value;
    assert.equal(await login.sessionStatus(), status);
    await assert.rejects(collect(login), { code });
  }
  store.value = record(undefined, { expiresAt: 0 });
  assert.equal(await login.sessionStatus(), "expired");
  assert.deepEqual(await login.discover(), [], "automatic discovery does not refresh or request an expired session");
});

test("offline sign-in exchange and ChatGPT model discovery do not advertise tools without protocol evidence", async () => {
  const store = memory();
  let authorization;
  const requests = [];
  const login = new OpenAILogin(store, hostId, async (url, init) => {
    requests.push(url);
    assert.equal(init.redirect, "error");
    if (url === "https://auth.openai.com/api/accounts/oauth/token") {
      assert.equal(init.body.get("code_verifier"), authorization.verifier);
      return Response.json({ access_token: "fixture-access", refresh_token: "fixture-refresh",
        id_token: idToken({ sub: "fixture-account", nonce: new URL(authorization.url).searchParams.get("nonce") }), scope });
    }
    assert.equal(url, "https://api.openai.com/v1/models");
    assert.equal(init.headers.authorization, "Bearer fixture-access");
    return Response.json({ models: [
      { visibility: "list", slug: "fixture-model", display_name: "Synthetic" },
      { visibility: "hide", slug: "hidden" },
    ] });
  });
  const redirect = "http://127.0.0.1:1234/auth/callback";
  authorization = await login.authorizationUrl(redirect);
  const exchange = () => login.exchangeCode("fixture-code", "fixture-client", redirect, authorization.state, authorization.verifier);
  assert.equal(await exchange(), true);
  await assert.rejects(exchange(), /state or PKCE/);
  assert.deepEqual(await login.discover(undefined, true), [{ id: "fixture-model", name: "Synthetic",
    runtime: "openai", template: "responses", supportsTools: false, supportsStreaming: true }]);
  assert.equal(requests.length, 2);
});

test("OAuth cancellation before exchange consumes the pending callback without sending a request", async () => {
  const store = memory();
  const login = new OpenAILogin(store, hostId, async () => assert.fail("cancelled attempt contacted token endpoint"));
  const redirect = "http://127.0.0.1:1234/auth/callback";
  const { state, verifier } = await login.authorizationUrl(redirect);
  const signal = AbortSignal.abort();
  await assert.rejects(login.exchangeCode("synthetic", "client", redirect, state, verifier, signal), { name: "AbortError" });
  await assert.rejects(login.exchangeCode("synthetic", "client", redirect, state, verifier), /state or PKCE/);
  assert.equal(store.value, undefined);
});

test("renewal can update tokens, exposes usage, and rejects a different subject even with the same client ID", async () => {
  for (const changed of [false, true]) {
    const store = memory(record(undefined, { expiresAt: 0 }));
    const requests = [];
    const login = new OpenAILogin(store, hostId, async (url, init) => {
      requests.push(url);
      assert.equal(init.redirect, "error");
      if (url === "https://auth.openai.com/api/accounts/oauth/token") {
        assert.equal(init.body.get("grant_type"), "refresh_token");
        return Response.json({ access_token: "fixture-new-access",
          id_token: idToken({ sub: changed ? "another-subject" : "fixture-account" }) });
      }
      assert.equal(url, "https://api.openai.com/v1/responses");
      assert.equal(init.headers.authorization, "Bearer fixture-new-access");
      assert.equal(JSON.parse(init.body).store, false);
      return sse({ type: "response.output_text.delta", delta: "ok" },
        { ...complete, response: { usage: { input_tokens: 11, output_tokens: 3 } } });
    });
    await login.prepareInference();
    if (changed) {
      await assert.rejects(collect(login), { code: "chatgpt_account_changed" });
      assert.equal(store.value.accessToken, "fixture-access", "unexpected tokens were not saved");
    } else {
      assert.deepEqual(await collect(login), [
        { type: "delta", content: "ok" }, { type: "complete", usage: { input: 11, output: 3 } },
      ]);
      assert.equal(await login.sessionStatus(), "connected");
    }
    assert.equal(requests.length, changed ? 1 : 2);
  }
});

test("a replacement after consent preparation is blocked for text as well as tools", async () => {
  const store = memory(record());
  const login = new OpenAILogin(store, hostId, async () => assert.fail("workspace input reached unexpected account"));
  await login.prepareInference();
  store.value = record("other-account");
  assert.equal(await login.sessionStatus(), "account-changed");
  await assert.rejects(collect(login), { code: "chatgpt_account_changed" });
  store.value = undefined;
  await assert.rejects(collect(login), { code: "chatgpt_signed_out" });
});

test("cancelling an in-flight renewal does not save tokens or start inference", async () => {
  const store = memory(record(undefined, { expiresAt: 0 }));
  const controller = new AbortController();
  const requests = [];
  const login = new OpenAILogin(store, hostId, async (url) => {
    requests.push(url);
    controller.abort();
    // Simulate a transport that does not honor its signal and returns anyway.
    return Response.json({ access_token: "fixture-new-access" });
  });
  await assert.rejects(collect(login, controller.signal), { name: "AbortError" });
  assert.deepEqual(requests, ["https://auth.openai.com/api/accounts/oauth/token"]);
  assert.equal(store.value.accessToken, "fixture-access");
});

test("synthetic function round trip never sends workspace data and stops after an account switch", async () => {
  for (const changed of [false, true]) {
    const store = memory(record());
    const sent = [];
    const login = new OpenAILogin(store, hostId, async (url, init) => {
      assert.equal(url, "https://api.openai.com/v1/responses");
      const request = JSON.parse(init.body);
      sent.push(request);
      assert.equal(request.store, false);
      assert.doesNotMatch(JSON.stringify(request), /Synthetic only/);
      if (request.tools) {
        assert.deepEqual(request.tools[0].tools.map(({ name }) => name), ["vain_check"]);
        if (changed) store.value = record("another-account");
        return sse({ type: "response.output_item.done", item: { type: "function_call",
          namespace: "vain", call_id: "fixture-call", name: "vain_check", arguments: "{}" } }, complete);
      }
      assert.deepEqual(request.input.at(-1), { type: "function_call_output", call_id: "fixture-call", output: "vain_probe_ok" });
      return sse({ type: "response.output_text.delta", delta: "vain_probe_ok" }, complete);
    });
    const validation = login.verifyTools("fixture-model", new AbortController().signal);
    if (changed) await assert.rejects(validation, { code: "chatgpt_account_changed" });
    else await validation;
    assert.equal(await login.hasToolVerification("fixture-model"), !changed);
    assert.equal(sent.length, changed ? 1 : 2);
  }
});

test("rate limit and incomplete stream are distinct, with no tool call from a truncated response", async () => {
  let wire = Response.json({ error: "fixture-private-body" }, { status: 429 });
  const login = new OpenAILogin(memory(record()), hostId, async () => wire);
  await assert.rejects(collect(login), (error) => error.code === "rate_limit" &&
    !error.message.includes("fixture-private-body"));
  wire = sse({ type: "response.output_item.done", item: { type: "function_call",
    name: "fixture", arguments: "{}", call_id: "unfinished" } });
  assert.deepEqual((await collect(login)).map(({ type, code }) => [type, code]), [["error", "truncated"]]);
});
