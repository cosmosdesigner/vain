import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { adaptEventToRunEvent, adaptInternalToolToSdk, adaptRequestToMessages } from "../build/host/adapter.js";
import { createCodingApplication } from "../build/host/coding-application.js";
import { openDailyApplication } from "../build/host/daily-application.js";
import { ScriptedProvider } from "../build/providers/scripted-provider.js";
import { validateMessage, validateRunEvent } from "../build/sdk/index.js";

const tool = { name: "read", description: "Read a fixture", inputSchema: { type: "object" } };
test("regression: request adapter preserves ordered messages and tool correlation", () => {
  const messages = [
    { role: "system", content: "Stay within the fixture." },
    { role: "user", content: "Read note.txt." },
    { role: "assistant", content: "Reading." },
    { role: "tool", content: "user note", toolName: "read", toolCallId: "read-1" },
  ];
  const adapted = adaptRequestToMessages({ model: "fixture", messages, tools: [tool] });
  const wire = JSON.parse(JSON.stringify(adapted));
  assert.deepEqual(wire.slice(0, -1), messages);
  assert.equal(wire.at(-1).role, "system");
  assert.deepEqual(JSON.parse(wire.at(-1).content), tool);
  assert.ok(wire.every((message) => validateMessage(message)));
});

for (const [input, data, callId] of [
  [{ type: "delta", content: "public", thinking: "internal" }, { delta: "public" }],
  [{ type: "tool-call", name: "read", argumentsRaw: '{"path":"note.txt"}', callId: "read-1" },
    { toolName: "read", argumentsRaw: '{"path":"note.txt"}' }, "read-1"],
  [{ type: "tool-result", name: "read", result: "user note" }, { result: "user note" }],
  [{ type: "complete", usage: { input: 5, output: 1 } }, undefined],
  [{ type: "error", message: "no fixture", code: "missing" }, { message: "no fixture", code: "missing" }],
]) {
  test(`regression: event adapter publishes ${input.type} in the SDK schema`, () => {
    const wire = JSON.parse(JSON.stringify(adaptEventToRunEvent(input, "session", "turn")));
    assert.ok(validateRunEvent(wire), JSON.stringify(validateRunEvent.errors));
    const { id, ...payload } = wire;
    assert.match(id, /^[\da-f-]{36}$/);
    assert.deepEqual(payload, { type: input.type, sessionId: "session", turnId: "turn",
      ...(callId && { callId }), ...(data && { data }) });
  });
}

for (const capabilityType of ["read", "write", "search", "run", undefined]) {
  test(`regression: tool adapter maps ${capabilityType ?? "unspecified"} capabilities`, () => {
    assert.deepEqual(adaptInternalToolToSdk({ ...tool, capabilityType }),
      { ...tool, capabilityType: capabilityType ?? "unknown" });
  });
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-regression-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  return { root, workspace };
}

for (const profile of ["personal", "work"]) {
  test(`regression: local to ${profile} persists without crossing profiles`, async (t) => {
    const { root, workspace } = await fixture(t);
    const state = join(root, "state"), other = join(root, "other");
    const note = join(workspace, "note.txt");
    await mkdir(other);
    await writeFile(note, "keep my edits\n");
    const transport = t.mock.method(globalThis, "fetch", async () => assert.fail("unexpected provider request"));
    const local = await openDailyApplication(workspace, state);
    assert.equal(local.kind, "local");
    assert.deepEqual(await readdir(state), []);
    const bound = await local.bind(profile);
    t.after(() => bound.close());
    await assert.rejects(() => local.client.run({ instruction: "Read note.txt." }, undefined, undefined,
      new AbortController().signal, () => {}), /Restart Vain/);
    const reopened = await openDailyApplication(workspace, state);
    t.after(() => reopened.client.close());
    assert.equal(reopened.kind, profile);
    await assert.rejects(() => reopened.bind(profile === "work" ? "personal" : "work"), /already bound/);
    const unrelated = await openDailyApplication(other, state);
    t.after(() => unrelated.client.close());
    assert.equal(unrelated.kind, "local");
    const entries = await readdir(state);
    assert.equal(entries.length, 1);
    assert.match(entries[0], /^profile-[a-f0-9]{64}$/);
    const binding = join(state, entries[0]);
    assert.equal(await readFile(binding, "utf8"), `${profile}\n`);
    assert.equal((await stat(binding)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(workspace), ["note.txt"]);
    assert.deepEqual(await readdir(other), []);
    assert.equal(await readFile(note, "utf8"), "keep my edits\n");
    assert.equal(transport.mock.callCount(), 0);
  });
}

for (const decision of ["allow", "deny"]) {
  test(`regression: resume interrupted verification with ${decision}`, { timeout: 15_000 }, async (t) => {
    const { root, workspace } = await fixture(t);
    const database = join(root, "sessions.sqlite"), sessionId = "regression";
    const note = "agent-before\nuser note\n";
    await writeFile(join(workspace, "note.txt"), note);
    const worker = fileURLToPath(new URL("./fixtures/session-interruption.mjs", import.meta.url));
    const crashed = spawnSync(process.execPath, [worker, "before-call", workspace, database, sessionId], {
      encoding: "utf8", timeout: 5000,
    });
    assert.ifError(crashed.error);
    assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
    assert.deepEqual(await readdir(workspace), ["note.txt"]);
    const provider = new ScriptedProvider([[{ type: "delta", content: "Finished the scripted turn." }, { type: "complete" }]]);
    const app = await createCodingApplication({ workspace, database, profile: { kind: "personal" }, provider,
      modelBudgets: { fixture: { contextTokens: 16000, reserveTokens: 1000 } } });
    t.after(() => app.close());
    const [{ turnId }] = await app.listResumable();
    const original = (await app.readHistory(sessionId)).find(({ type }) => type === "approval");
    assert.equal(original.data.decision, "pending");
    assert.equal((await app.resumeTurn({ sessionId })).reason, "approval_required");
    assert.equal(provider.requests.length, 0);
    const resumed = await app.resumeTurn({ sessionId, approve(request) {
      assert.deepEqual(request.target, original.data.request.target);
      assert.equal(request.callId, original.callId);
      return decision;
    } });
    assert.equal(resumed.turnId, turnId);
    assert.deepEqual(await app.listResumable(), []);
    const history = await app.readHistory(sessionId);
    assert.equal(history.findLast(({ type }) => type === "approval").data.decision, decision);
    const intent = history.filter(({ type }) => type === "tool-intent");
    assert.equal(intent.length, decision === "allow" ? 1 : 0);
    assert.deepEqual((await readdir(workspace)).sort(), decision === "allow" ? ["effects.txt", "note.txt"] : ["note.txt"]);
    assert.equal(await readFile(join(workspace, "note.txt"), "utf8"), note);
    const observed = JSON.parse(history.find(({ type }) => type === "tool-result").data.result);
    if (decision === "allow") {
      assert.equal(await readFile(join(workspace, "effects.txt"), "utf8"), "once\n");
      assert.equal(observed.exitCode, 0);
    } else {
      assert.equal(observed.code, "denied");
      assert.equal(observed.exitCode, null);
    }
  });
}
