import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RouteSelectionError, selectRoute } from "../build/core/routing.js";
import { metrics, openDailyApplication } from "../build/host/daily-application.js";
import { ChatGPTDiscoveryError } from "../build/providers/openai-login.js";

const local = "http://127.0.0.1:11434";
const remote = "https://fixtures.invalid";
const candidate = (key, outbound = false) => ({
  model: { key, model: key, runtime: "ollama", contextTokens: 32768, reserveTokens: 1024,
    evidence: "synthetic catalog only", tested: ["read"], endpoint: outbound ? remote : local },
  backend: "ollama-native", remote: outbound, destination: outbound ? remote : local,
});
const signal = () => new AbortController().signal;

test("undefined, nonfinite and negative context room skip probing; zero room fits", async () => {
  const rooms = [undefined, NaN, Infinity, -Infinity, -1, 0];
  const candidates = rooms.map((_, i) => candidate(`model-${i}`));
  const probed = [];
  const result = await selectRoute({
    candidates, signal: signal(), required: ["read"],
    remaining: item => rooms[candidates.indexOf(item)],
    availability: async item => { probed.push(item.model.key); },
  });
  assert.equal(result.item, candidates[5]);
  assert.equal(result.remaining, 0);
  assert.deepEqual(probed, ["model-5"]);
  assert.equal(result.rejectedCount, 5);
  assert.deepEqual(result.rejections, candidates.slice(0, 3).map(({ model }) =>
    ({ key: model.key, code: "context-does-not-fit" })));
  assert.match(result.reason, /\+2 more/);
});

test("local-only Auto and pins reject remote routes before context and availability callbacks", async () => {
  const nearby = candidate("nearby");
  const cloud = candidate("cloud", true);
  const checked = [], probed = [];
  const options = {
    candidates: [cloud, nearby], signal: signal(), required: ["read"], localOnly: true,
    remaining(item) { checked.push(item.model.key); return 1024; },
    async availability(item) { probed.push(item.model.key); return "model-not-served"; },
  };
  await assert.rejects(selectRoute({ ...options, intent: "ambiguous" }), /Choose Ask, Plan, Code or Review/);
  assert.deepEqual(checked, []);
  assert.deepEqual(probed, []);
  await assert.rejects(selectRoute(options), error => {
    assert.ok(error instanceof RouteSelectionError);
    assert.deepEqual(error.rejections, [
      { key: "nearby", code: "model-not-served" },
      { key: "cloud", code: "local-only" },
    ]);
    assert.equal(error.rejectedCount, 2);
    return true;
  });
  await assert.rejects(selectRoute({ ...options, pin: "cloud" }), {
    rejections: [{ key: "cloud", code: "local-only" }],
    rejectedCount: 1,
  });
  assert.deepEqual(checked, ["nearby"]);
  assert.deepEqual(probed, ["nearby"]);
});

test("failed route diagnostics bound and sanitize provider results and exceptions", async () => {
  const marker = "opaque-provider-detail";
  const candidates = [candidate(marker + "\n"), ...Array.from({ length: 10 }, (_, i) => candidate(`other-${i}`))];
  await assert.rejects(selectRoute({
    candidates, signal: signal(), required: ["read"],
    remaining: () => 1,
    async availability(item) {
      if (item === candidates[0]) return marker;
      if (item === candidates[1]) throw new Error(marker);
      return "rate-limit";
    },
  }), error => {
    assert.ok(error instanceof RouteSelectionError);
    assert.deepEqual(error.rejections, [
      { key: "(invalid model key)", code: "endpoint-unavailable" },
      { key: "other-0", code: "endpoint-unavailable" },
      { key: "other-1", code: "rate-limit" },
    ]);
    assert.equal(error.rejectedCount, 11);
    assert.match(error.message, /\+8 more/);
    assert.doesNotMatch(error.message, /opaque-provider-detail|other-2/);
    return true;
  });
});

test("daily ambiguous routing reports local-only Ask and keeps failed selection diagnostics sanitized", async t => {
  const root = await mkdtemp(join(tmpdir(), "vain-routing-privacy-"));
  const workspace = join(root, "workspace"), state = join(root, "state");
  let client;
  t.after(async () => { await client?.close(); await rm(root, { force: true, recursive: true }); });
  await Promise.all([mkdir(workspace), mkdir(state, { mode: 0o700 })]);
  await writeFile(join(state, "config.json"), JSON.stringify({
    models: [candidate("cloud", true).model, candidate("nearby").model],
    profiles: { personal: { allowRemoteInference: true } },
  }));
  ({ client } = await openDailyApplication(workspace, state, "personal"));
  const requests = [];
  let available = false;
  let route;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    requests.push([url.origin, init.method ?? "GET"]);
    if (!available) throw new ChatGPTDiscoveryError("opaque-provider-detail", "rate_limit");
    if (url.pathname === "/api/tags") return Response.json({ models: [{ name: "nearby", size: 1, digest: "a".repeat(64) }] });
    assert.match(route?.reason, /Ambiguous request · Ask, local only/);
    return Response.json({ message: { content: "fixture" }, done: true });
  });
  const before = { ...metrics };
  await assert.rejects(client.run({ instruction: "This one." }, undefined, undefined, signal(),
    () => assert.fail("No route should be selected")), error => {
    assert.ok(error instanceof RouteSelectionError);
    assert.deepEqual(error.rejections, [
      { key: "nearby", code: "rate-limit" },
      { key: "cloud", code: "local-only" },
    ]);
    assert.match(error.message, /rate limited.*local-only/);
    assert.doesNotMatch(error.message, /opaque-provider-detail/);
    return true;
  });
  assert.deepEqual(requests, [[local, "GET"]]);
  assert.equal(metrics.discoveryRequests - before.discoveryRequests, 1);
  assert.equal(metrics.routingInferenceCalls, before.routingInferenceCalls);
  assert.equal(metrics.turnInferenceCalls, before.turnInferenceCalls);

  available = true;
  const outcome = await client.run({ instruction: "This one." }, undefined, undefined, signal(), info => { route = info; });
  assert.equal(outcome.status, "completed");
  assert.equal(route.mode, "ask");
  assert.deepEqual(requests.slice(1), [[local, "GET"], [local, "POST"]]);
});
