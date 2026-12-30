import assert from "node:assert/strict";
import test from "node:test";
import { inferDailyMode, modelEvidenceLevel, selectRoute, taskCapabilities } from "../build/core/routing.js";
import { ProviderHttpError, providerFailureKind, providerRetryDelay, providerSwitchSuggestion,
  waitForProviderRetry } from "../build/core/provider-retry.js";
import { runCodingTurn } from "../build/core/coding-turn.js";
import { InMemorySessionStore } from "../build/host/composition.js";
import { openDailyApplication } from "../build/host/daily-application.js";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("daily intent inference is deterministic for Portuguese and English task prompts", () => {
  for (const [mode, prompts] of Object.entries({
    ask: [
      "Onde é consumido AccountDto.displayName? Não alteres nem executes comandos.",
      "Where is `AccountDto.displayName` consumed? Give file and line; do not edit or execute commands.",
      "Explica como corrigir o teste sem alterar ficheiros.", "Explain how to fix the fixture.",
    ],
    plan: [
      "Planeia a correção e indica como a verificar. Não escrevas código.",
      "Draft a plan to add locale and verify the fallback without editing files.",
      "Plan how to update the DTO and run the test suite.",
    ],
    review: [
      "Revê o comportamento do consumidor e aponta regressões. Só leitura.",
      "Review the candidate account consumer behavior for regressions. Do not edit or execute commands.",
      "Verifica se existem regressões sem correr testes.",
    ],
    code: [
      "Corrige o teste do consumidor e executa os testes.", "Executa `node --test`.",
      "Add optional locale and run `dto-test`.", "Run the existing tests without changing the environment.",
    ],
    ambiguous: ["Continua, por favor", "E agora?", "AccountDto", "Maybe locale?",
      "Fix the failing test, but do not edit any files.", "Explica e corrige o teste sem alterar ficheiros.",
      "Plan the migration and implement it."],
  })) for (const prompt of prompts) {
    assert.equal(inferDailyMode(prompt), mode, prompt);
    assert.equal(inferDailyMode(prompt.normalize("NFD")), mode, prompt);
  }
  assert.deepEqual(taskCapabilities("Review the failing test; don't edit."), ["read"]);
  assert.deepEqual(taskCapabilities("Adiciona locale e executa os testes."), ["read", "edit", "run"]);
  assert.deepEqual(taskCapabilities("Continue, por favor", ["read"]), ["read"]);
});

const candidate = (key, tested, { remote = false, ...model } = {}) => ({
  backend: remote ? "openai-responses" : "ollama-native",
  destination: remote ? "https://api.openai.com" : "http://127.0.0.1:11434",
  remote, model: { key, runtime: remote ? "openai" : "ollama", model: key,
    contextTokens: 8192, reserveTokens: 1024, evidence: "synthetic catalog only", tested, ...model },
});

test("discovery, protocol compatibility and task evidence are distinct, even with an explicit pin", async () => {
  const discovered = candidate("discovered", []);
  const protocol = candidate("protocol", [], { functionTools: true });
  const eligible = candidate("eligible", ["read"]);
  const missingEvidence = candidate("missing-evidence", ["read"], { evidence: " " });
  const cloud = candidate("cloud", ["read"], { remote: true });
  assert.deepEqual([discovered, protocol, eligible, missingEvidence].map(({ model }) => modelEvidenceLevel(model)),
    ["discovered", "protocol-compatible", "task-validated", "discovered"]);
  assert.equal(modelEvidenceLevel(discovered.model, true), "protocol-compatible");

  const probed = [];
  const options = { candidates: [cloud, discovered, protocol, missingEvidence, eligible], required: ["read"],
    signal: new AbortController().signal, availability: async (route) => { probed.push(route.model.key); },
    remaining: () => 2048 };
  await assert.rejects(selectRoute({ ...options, intent: "ambiguous" }), /Choose Ask, Plan, Code or Review/);
  assert.deepEqual(probed, []);
  const selected = await selectRoute(options);
  assert.equal(selected.item, eligible);
  assert.deepEqual((await selectRoute(options)).rejected, selected.rejected);
  assert.match(selected.reason, /first eligible local model; tested read \(task-validated\)/);
  assert.match(selected.reason, /Skipped: discovered: not tested for read/);
  assert.deepEqual(selected.rejected, [
    "discovered: not tested for read",
    "protocol: select this function-verified model explicitly",
    "missing-evidence: no task validation evidence",
  ]);
  assert.deepEqual(probed, ["eligible", "eligible"]);
  await assert.rejects(selectRoute({ ...options, pin: discovered.model.key }), /Pinned model discovered/);
  const pinned = await selectRoute({ ...options, pin: protocol.model.key });
  assert.equal(pinned.evidence, "protocol-compatible");
  assert.match(pinned.reason, /Pinned; function protocol verified; task capabilities not evaluated/);
});

test("failure classes and retry ceilings distinguish overflow, rate limit, connection and truncation", async () => {
  const overflow = new ProviderHttpError("fixture", 503, null, true);
  const rate = new ProviderHttpError("fixture", 429, "10");
  const reset = new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
  assert.equal(providerFailureKind(overflow), "context-overflow");
  assert.equal(providerRetryDelay(overflow, false, 0), undefined);
  assert.equal(providerFailureKind(rate), "rate-limit");
  assert.equal(providerRetryDelay(rate, false, 0), 10_000);
  assert.equal(providerRetryDelay(rate, false, 3), undefined);
  assert.equal(providerFailureKind(reset), "connection-failure");
  assert.ok(providerRetryDelay(reset, false, 0) >= 1800);
  assert.equal(providerFailureKind("truncated"), "incomplete-stream");
  assert.equal(providerRetryDelay(Error(), true, 1), undefined);
  assert.equal(providerSwitchSuggestion(["connection-failure", "rate-limit"]), undefined);
  assert.match(providerSwitchSuggestion(["connection-failure", "incomplete-stream"]), /no switch was made/);

  const controller = new AbortController();
  const waiting = waitForProviderRetry(60_000, controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
});

test("transport failure after a tool round does not repeat the effect or open the alternative destination", async () => {
  let effects = 0, remoteRequests = 0, localRequests = 0;
  const local = { ...candidate("local", ["run"]), provider: { id: "ollama-native", async *stream(request) {
    if (++localRequests === 1) {
      yield { type: "tool-call", name: "record", callId: "once", argumentsRaw: "{}" };
      yield { type: "complete" };
    } else {
      assert.equal(request.messages.filter((message) => message.role === "tool").length, 1);
      yield { type: "delta", content: "partial" }; // already started; no retry
      throw new ProviderHttpError("fixture", 503, null);
    }
  } } };
  const cloud = { ...candidate("cloud", ["run"], { remote: true }), provider: {
    id: "openai-responses", async *stream() { remoteRequests++; },
  } };
  const selected = await selectRoute({ candidates: [cloud, local], required: ["run"],
    signal: new AbortController().signal, availability: async () => undefined, remaining: () => 2048 });
  const store = new InMemorySessionStore();
  const finish = await runCodingTurn({ instruction: "Run the fixture.", model: selected.item.model.model, sessionId: "fixture" }, {
    store, provider: selected.item.provider, providerDecision: "allow", providerTarget: { destination: selected.item.destination },
    decide: () => "allow", workspace: ".", profile: "local", modelBudget: selected.item.model,
    tools: () => [{ definition: { name: "record", description: "Synthetic counter", inputSchema: { type: "object" } },
      prepare: () => ({ request: {}, target: {}, execute: async () => ({ ok: true, count: ++effects }) }) }],
  });
  assert.equal(finish.reason, "provider_unavailable");
  assert.deepEqual({ effects, localRequests, remoteRequests }, { effects: 1, localRequests: 2, remoteRequests: 0 });
});

test("the daily host suggests a switch only after consecutive failures of the same route", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vain-route-"));
  const workspace = join(root, "workspace"), state = join(root, "state");
  await Promise.all([mkdir(workspace), mkdir(state, { mode: 0o700 })]);
  const a = candidate("a", ["read"]), b = candidate("b", ["read"]);
  await writeFile(join(state, "config.json"), JSON.stringify({
    models: [a.model, b.model].map((model) => ({ ...model, contextTokens: 32768 })),
  }));
  const { client } = await openDailyApplication(workspace, state, "personal");
  t.after(async () => { await client.close(); await rm(root, { recursive: true, force: true }); });
  let success = false;
  const sent = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, a.destination);
    assert.equal(init.redirect, "error");
    if (url.pathname === "/api/tags") return Response.json({ models: [{ name: "a" }, { name: "b" }] });
    assert.equal(url.pathname, "/api/chat");
    sent.push(JSON.parse(init.body).model);
    return new Response(success
      ? '{"message":{"content":"fixture"},"done":true}\n'
      : '{"done":true,"done_reason":"length"}\n');
  });
  let session;
  const run = (pin) => client.run({ instruction: "Explain the fixture." }, session, pin,
    new AbortController().signal, (route) => { session = route.session; });
  assert.equal((await run("a")).routeSuggestion, undefined);
  assert.equal((await run("b")).routeSuggestion, undefined);
  assert.equal((await run("a")).routeSuggestion, undefined);
  const repeated = await run("a");
  assert.equal(repeated.reason, "incomplete");
  assert.match(repeated.routeSuggestion, /no switch was made/);
  success = true;
  assert.equal((await run("a")).status, "completed");
  success = false;
  assert.equal((await run("a")).routeSuggestion, undefined);
  assert.deepEqual(sent, ["a", "b", "a", "a", "a", "a"]);
});
