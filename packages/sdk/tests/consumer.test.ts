import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  assertValid, validateManifest, validateMessage, validatePolicyDecisionRequest, validateRunEvent, validateTool,
  type Message, type PolicyDecisionRequest, type PortableAddon, type PortableContribution,
  type PortableManifest, type RunEvent, type ToolDefinition,
} from "@vain/sdk";
import { bundle } from "@vain/sdk/bundle";
import { MANIFEST_SCHEMA, MESSAGE_SCHEMA, RUN_EVENT_SCHEMA, TOOL_SCHEMA } from "@vain/sdk/schemas";
import { createPortableAddonHarness, PortableTestError } from "@vain/sdk/testing";

test("compiled SDK exposes public schemas and checks tool, message, policy and event boundaries", () => {
  assert.deepEqual([MANIFEST_SCHEMA.$id, MESSAGE_SCHEMA.$id, RUN_EVENT_SCHEMA.$id, TOOL_SCHEMA.$id],
    ["vain-extension-manifest-1.0", "vain-message-1.0", "vain-run-event-1.0", "vain-tool-definition-1.0"]);
  const tool: ToolDefinition = {
    name: "word_count", description: "Count words", inputSchema: { type: "object", properties: { text: { type: "string" } } },
  };
  const message: Message = { role: "tool", content: '{"words":2}', toolName: tool.name, toolCallId: "call-1" };
  const event: RunEvent = {
    id: "event-1", sessionId: "session-1", turnId: "turn-1", callId: "call-1",
    type: "tool-result", data: { result: message.content },
  };
  const request: PolicyDecisionRequest = { sessionId: event.sessionId, turnId: "turn-1", reason: "Read synthetic input" };
  assertValid(validateTool, tool, "tool");
  assertValid(validateMessage, message, "message");
  assertValid(validateRunEvent, event, "event");
  assertValid(validatePolicyDecisionRequest, request, "policy");
  assert.throws(() => assertValid(validateTool, { ...tool, name: "not a tool" }, "contribution"), /contribution is invalid/);
  assert.equal(validateMessage({ ...message, role: "user" }), false);
  assert.equal(validateRunEvent({ ...event, data: { result: { words: 2 } } }), false);
  assert.equal(validatePolicyDecisionRequest({ ...request, reason: null }), false);
});

test("compiled authoring example emits a portable archive through public SDK exports", () => {
  const path = fileURLToPath(new URL("../examples/word-count.js", import.meta.url));
  const archiveText = execFileSync(process.execPath, [path], { encoding: "utf8", timeout: 10_000 }).trim();
  const archive = JSON.parse(archiveText);
  const raw = archive.files["manifest.json"];
  const manifest: PortableManifest = JSON.parse(raw);
  const source = archive.files[manifest.entry];
  const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
  assert.equal(archive.format, 1);
  assertValid(validateManifest, manifest, "portable manifest");
  assert.equal(validateManifest({ ...manifest, version: "not-semver" }), false);
  assert.equal(manifest.entrySha256, digest(source));
  assert.equal(archive.sha256, digest(JSON.stringify([raw, manifest.entry, source])));
  assert.deepEqual(manifest.capabilities, []);
  assert.equal(manifest.contributions.tools[0].name, "count_words");
  assert.throws(() => bundle({ ...manifest, entry: "../escape.js" }, source), /Invalid portable entry/);
  assert.throws(() => bundle(manifest, ""), /Invalid portable entry/);
});

const inspectFixture: PortableContribution = {
  name: "inspect_fixture", description: "Inspect synthetic text",
  inputSchema: {
    type: "object", properties: { query: { type: "string", minLength: 1 } },
    required: ["query"], additionalProperties: false,
  },
};

test("compiled testing export runs a trusted callback with explicit synthetic service grants", () => {
  const addon: PortableAddon = {
    invoke(_name, { query }, host) {
      if (!host.capability?.({ type: "read", path: "docs/note.txt" })) return { ok: false };
      const read = host.read("docs/note.txt");
      const search = host.search("docs", String(query));
      const previous = host.storage.get("last");
      host.storage.set("last", String(query));
      return { ok: true, read, search, previous };
    },
  };
  const entries = [{ path: "docs/note.txt", line: 2, text: "fixture match" }];
  const harness = createPortableAddonHarness(addon, {
    contributions: [inspectFixture],
    fixtures: {
      reads: { "docs/note.txt": "sample\nfixture match\n" },
      searches: [{ path: "docs", query: "fixture", entries, truncated: true }],
      storage: { last: "seed" },
    },
  });
  const grants = { read: ["docs/note.txt"], search: ["docs"], storageRead: true, storageWrite: true };
  const input = { query: "fixture" };
  assert.deepEqual(harness.invoke(inspectFixture.name, input, grants), {
    ok: true, read: { content: "sample\nfixture match\n", totalLines: 2, truncated: false },
    search: { entries, truncated: true }, previous: "seed",
  });
  const history = harness.history;
  assert.deepEqual(history, [
    { operation: "capability", outcome: "allowed" },
    { operation: "read", outcome: "allowed" },
    { operation: "search", outcome: "allowed" },
    { operation: "storage-read", outcome: "allowed" },
    { operation: "storage-write", outcome: "allowed" },
  ]);
  assert.equal(harness.invoke(inspectFixture.name, input, grants).previous, "fixture");
  assert.equal(history.length, 5);
  assert.equal(harness.history.length, 10);
});

test("testing host denies by default, checks exact paths and never runs processes", () => {
  const addon: PortableAddon = {
    invoke(_name, { query }, host) {
      switch (query) {
        case "read":
          assert.equal(host.capability?.({ type: "read", path: "dir/item" }), false);
          host.read("dir/item");
          break;
        case "search": host.search(".", "needle"); break;
        case "get": host.storage.get("item"); break;
        case "set": host.storage.set("item", "replacement"); break;
        case "process":
          assert.equal(host.capability?.({ type: "process" }), false);
          host.process();
          break;
        case "missing": host.read("missing"); break;
      }
      return { ok: true };
    },
  };
  const harness = createPortableAddonHarness(addon, {
    contributions: [inspectFixture],
    fixtures: { reads: { "dir/item": "secret-looking sample" }, storage: { item: "sample" } },
  });
  for (const query of ["read", "search", "get", "set", "process"]) {
    assert.throws(() => harness.invoke(inspectFixture.name, { query }), { code: "capability_denied" });
  }
  assert.throws(() => harness.invoke(inspectFixture.name, { query: "read" }, { read: ["dir"] }),
    { code: "capability_denied" });
  assert.throws(() => harness.invoke(inspectFixture.name, { query: "set" }, { storageRead: true }),
    { code: "capability_denied" });
  assert.throws(() => harness.invoke(inspectFixture.name, { query: "missing" }, { read: ["missing"] }),
    { code: "fixture_missing" });
  assert.deepEqual(harness.history, [
    { operation: "capability", outcome: "denied" },
    { operation: "read", outcome: "denied" },
    { operation: "search", outcome: "denied" },
    { operation: "storage-read", outcome: "denied" },
    { operation: "storage-write", outcome: "denied" },
    { operation: "capability", outcome: "denied" },
    { operation: "process", outcome: "denied" },
    { operation: "capability", outcome: "denied" },
    { operation: "read", outcome: "denied" },
    { operation: "storage-write", outcome: "denied" },
    { operation: "read", outcome: "missing" },
  ]);
});

test("testing host isolates fixtures and storage, and grants expire after the call", () => {
  let retained: Parameters<PortableAddon["invoke"]>[2] | undefined;
  const addon: PortableAddon = {
    invoke(_name, { query }, host) {
      retained = host;
      const previous = host.storage.get("value");
      if (query === "write") host.storage.set("value", "updated");
      return { ok: true, previous };
    },
  };
  const fixtures = { storage: { value: "seed" } };
  const options = { contributions: [inspectFixture], fixtures };
  const first = createPortableAddonHarness(addon, options);
  const second = createPortableAddonHarness(addon, options);
  fixtures.storage.value = "outside";
  assert.equal(first.invoke(inspectFixture.name, { query: "write" }, { storageRead: true, storageWrite: true }).previous, "seed");
  assert.ok(retained);
  assert.equal(retained.capability?.({ type: "storage-write" }), false);
  assert.throws(() => retained?.storage.set("value", "late"), { code: "capability_denied" });
  assert.equal(first.history.length, 2);
  assert.throws(() => first.invoke(inspectFixture.name, { query: "get" }), { code: "capability_denied" });
  assert.equal(first.invoke(inspectFixture.name, { query: "get" }, { storageRead: true }).previous, "updated");
  assert.deepEqual(second.history, []);
  assert.equal(second.invoke(inspectFixture.name, { query: "get" }, { storageRead: true }).previous, "seed");
  assert.equal(fixtures.storage.value, "outside");
});

test("testing harness rejects invalid contribution inputs before invoking the callback", () => {
  let calls = 0;
  const harness = createPortableAddonHarness({
    invoke() { calls++; return { ok: true }; },
  }, { contributions: [inspectFixture] });
  for (const input of [null, [], {}, { query: 3 }, { query: "" }, { query: "x", extra: true }]) {
    assert.throws(() => harness.invoke(inspectFixture.name, input),
      (error: unknown) => error instanceof PortableTestError && error.code === "addon_arguments");
  }
  assert.throws(() => harness.invoke("unknown", { query: "x" }), { code: "addon_contribution" });
  assert.equal(calls, 0);
  assert.deepEqual(harness.history, []);
  assert.deepEqual(harness.invoke(inspectFixture.name, { query: "valid" }), { ok: true });
  assert.equal(calls, 1);
});
