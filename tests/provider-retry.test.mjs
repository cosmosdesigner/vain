import assert from "node:assert/strict";
import test from "node:test";
import { ProviderHttpError, providerRetryDelay, waitForProviderRetry } from "../build/core/provider-retry.js";
import { LlamaServerProvider } from "../build/providers/llama-server-provider.js";
import { SplashProvider } from "../build/providers/splash-provider.js";

test("transient provider retries honor Retry-After and reject unbounded waits", () => {
  const response = (status, header = null) => new ProviderHttpError("fixture", status, header);
  assert.equal(providerRetryDelay(response(429, "10"), false, 0), 10_000);
  assert.equal(providerRetryDelay(response(503, "61"), false, 0), undefined);
  assert.equal(providerRetryDelay(response(401), false, 0), undefined);
  assert.equal(providerRetryDelay(response(504), false, 3), undefined);
  assert.equal(providerRetryDelay(Error(), true, 1), undefined);
  assert.ok(providerRetryDelay(response(502), false, 1) >= 3600);
});

test("retry backoff aborts without waiting for the delay", async () => {
  const controller = new AbortController();
  const pending = waitForProviderRetry(60_000, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("HTTP and SSE context rejections are normalized without forwarding the error body", async () => {
  for (const Provider of [LlamaServerProvider, SplashProvider]) {
    const provider = new Provider({ baseUrl: "http://127.0.0.1:1234" });
    const request = { model: "fixture", messages: [] };
    const error = { code: "context_length_exceeded", message: "opaque fixture payload" };
    const rejected = provider.stream(request, undefined, async () => Response.json({ error }, { status: 400 }));
    await assert.rejects(() => rejected.next(), (err) =>
      err.contextExceeded === true && !err.message.includes(error.message));
    const streamed = provider.stream(request, undefined, async () =>
      new Response(`data: ${JSON.stringify({ error })}\n\n`));
    const frame = (await streamed.next()).value;
    assert.equal(frame.code, "context_length_exceeded");
    assert.ok(!frame.message.includes(error.message));
    await streamed.return();
  }
});
