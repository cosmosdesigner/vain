import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { selectRoute } from "../build/core/routing.js";
import { openDailyApplication } from "../build/host/daily-application.js";
import { openDailyConfig } from "../build/host/daily-config.js";

const local = "http://127.0.0.1:11434";
const measurement = (capability, attempts, successes) => ({ capability, attempts, successes });
const catalog = (key, overrides) => ({
  key, model: key, runtime: "ollama", contextTokens: 32768, reserveTokens: 1024,
  evidence: "synthetic offline fixture", tested: ["read"], ...overrides,
});
const route = (model, remote = false) => ({
  model, backend: "ollama-native", destination: remote ? "https://fixtures.invalid" : local, remote,
});
const options = (candidates, overrides) => ({
  candidates, required: ["read"], signal: new AbortController().signal,
  remaining: () => 1, availability: async () => undefined, ...overrides,
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "vain-route-evidence-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const workspace = join(root, "workspace"), state = join(root, "state");
  await Promise.all([mkdir(workspace), mkdir(state, { mode: 0o700 })]);
  return { workspace, state, write: models => writeFile(join(state, "config.json"), JSON.stringify({ models })) };
}

test("daily config rejects malformed, duplicate or unvalidated evidence and preserves opt-in counts", async t => {
  const { workspace, state, write } = await fixture(t);
  const read = measurement("read", 10, 9);
  async function load(overrides) {
    await write([catalog("fixture", overrides)]);
    return (await openDailyConfig(state, workspace, { readOnly: true })).config.models[0];
  }
  assert.equal((await load()).measurements, undefined);
  assert.deepEqual((await load({ tested: ["read", "edit"], measurements: [read] })).measurements, [read]);
  for (const [label, overrides] of [
    ["null", { measurements: null }],
    ["empty", { measurements: [] }],
    ["unknown field", { measurements: [{ ...read, prompt: "not aggregate data" }] }],
    ["missing field", { measurements: [{ capability: "read", attempts: 10 }] }],
    ["duplicate capability", { measurements: [read, measurement("read", 20, 12)] }],
    ["untested capability", { measurements: [measurement("edit", 10, 9)] }],
    ["unknown capability", { measurements: [measurement("search", 10, 9)] }],
    ["zero attempts", { measurements: [measurement("read", 0, 0)] }],
    ["fractional attempts", { measurements: [measurement("read", 10.1, 9)] }],
    ["unsafe attempts", { measurements: [measurement("read", Number.MAX_SAFE_INTEGER + 1, 9)] }],
    ["negative successes", { measurements: [measurement("read", 10, -1)] }],
    ["too many successes", { measurements: [measurement("read", 10, 11)] }],
    ["no task evidence", { evidence: "  ", measurements: [read] }],
    ["chat only", { runtime: "openai", chatOnly: true, tested: [], measurements: [read] }],
    ["function protocol only", { runtime: "openrouter", functionTools: true, tested: [], measurements: [read] }],
  ]) await assert.rejects(load(overrides), /Invalid Vain config\.json/, label);
});

test("daily host selects the measured winner over the same offline catalog baseline; prior and pin win", async t => {
  const { workspace, state, write } = await fixture(t);
  const first = catalog("first"), second = catalog("second");
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, local);
    if (url.pathname === "/api/tags") {
      requests.push([init?.method ?? "GET"]);
      return Response.json({ models: [first, second].map(({ model }) => ({ name: model, size: 1, digest: "a".repeat(64) })) });
    }
    assert.equal(url.pathname, "/api/chat");
    requests.push([init.method, JSON.parse(init.body).model]);
    return Response.json({ message: { content: "fixture" }, done: true });
  });
  async function withCatalog(models, use) {
    await write(models);
    const { client } = await openDailyApplication(workspace, state);
    try {
      return await use(async (session, pin) => {
        let selected;
        const outcome = await client.run({ instruction: "Read the fixture.", mode: "ask" }, session, pin,
          AbortSignal.timeout(10000), info => { selected = info; });
        assert.equal(outcome.status, "completed");
        return selected;
      });
    } finally { await client.close(); }
  }
  const baseline = await withCatalog([first, second], run => run());
  assert.equal(baseline.model, "first");
  assert.match(baseline.reason, /first eligible local model/);
  await withCatalog([
    { ...first, measurements: [measurement("read", 10, 3)] },
    { ...second, measurements: [measurement("read", 10, 9)] },
  ], async run => {
    const ranked = await run();
    assert.equal(ranked.model, "second");
    assert.match(ranked.reason, /evidence-ranked local model.*catalog measurements for read: mean success 90\.0% across 10 attempts/);
    assert.equal((await run(baseline.session)).model, "first");
    assert.match((await run(undefined, "first")).reason, /Pinned/);
  });
  assert.deepEqual(requests, [
    ["GET"], ["POST", "first"], ["GET"], ["POST", "second"],
    ["GET"], ["POST", "first"], ["GET"], ["POST", "first"],
  ]);
});

test("ranking requires comparable full coverage and uses per-capability means, samples, then catalog order", async () => {
  const both = (key, read, edit) => route(catalog(key, {
    tested: ["read", "edit"], measurements: [read, edit].filter(Boolean),
  }));
  const a = both("first", measurement("read", 100, 100), measurement("edit", 1, 0));
  const b = both("second", measurement("read", 5, 3), measurement("edit", 5, 3));
  const c = both("partial", measurement("read", 10, 10));
  const pick = (candidates, overrides) => selectRoute(options(candidates, { required: ["read", "edit"], ...overrides }));
  assert.equal((await pick([a, b, c])).item, a);
  assert.equal((await pick([a, b])).item, b);
  assert.equal((await pick([a, b, c], { remaining: item => item === c ? -1 : 0 })).item, b);
  const more = both("more", measurement("read", 10, 6), measurement("edit", 10, 6));
  const same = both("same", measurement("read", 10, 6), measurement("edit", 10, 6));
  assert.equal((await pick([b, more, same])).item, more);
});

test("ranked candidates still need validation, context and availability; remote remains unordered and consent-gated", async () => {
  const scored = (key, successes, outbound) => route(catalog(key, {
    measurements: [measurement("read", 10, successes)],
  }), outbound);
  const a = scored("first", 2), b = scored("second", 9);
  const cloud = scored("cloud", 1, true), otherCloud = scored("other-cloud", 10, true);
  const untested = route(catalog("untested", { tested: [], measurements: [measurement("read", 10, 10)] }));
  const checked = [], probed = [];
  const request = options([cloud, otherCloud, untested, a, b], {
    localOnly: true,
    remaining(item) { checked.push(item.model.key); return 0; },
    async availability(item) { probed.push(item.model.key); return item === b ? "model-not-served" : undefined; },
  });
  const result = await selectRoute(request);
  assert.equal(result.item, a);
  assert.deepEqual(checked, ["first", "second"]);
  assert.deepEqual(probed, ["second", "first"]);
  assert.deepEqual(result.rejections, [
    { key: "untested", code: "missing-capabilities", missing: ["read"] },
    { key: "second", code: "model-not-served" },
  ]);
  await assert.rejects(selectRoute({ ...request, pin: cloud.model.key }), { rejections: [{ key: "cloud", code: "local-only" }] });
  await assert.rejects(selectRoute({ ...request, pin: b.model.key }), { rejections: [{ key: "second", code: "model-not-served" }] });
  assert.deepEqual(checked, ["first", "second", "second"]);
  assert.deepEqual(probed, ["second", "first", "second"]);
  const fallback = await selectRoute(options([cloud, otherCloud, a, b], { remaining: item => item.remote ? 0 : -1 }));
  assert.equal(fallback.item, cloud);
  assert.match(fallback.reason, /outbound approval required/);
  assert.doesNotMatch(fallback.reason, /evidence-ranked/);
});
