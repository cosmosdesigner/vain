import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { readFile, writeFile, mkdir, mkdtemp, rm, symlink, link, realpath } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCodingApplication } from "../build/host/coding-application.js";
import { restrictedCandidate } from "../build/host/native-platform.js";
import { InMemorySessionStore } from "../build/host/composition.js";
import { ScriptedProvider } from "../build/providers/scripted-provider.js";
import { OllamaProvider } from "../build/providers/ollama-provider.js";
import { SplashProvider } from "../build/providers/splash-provider.js";
import { runCodingTurn } from "../build/core/coding-turn.js";
import { validateRunEvent } from "../build/sdk/index.js";
import { acceptDto, changedFiles, makeDtoFixture, snapshot } from "./dto-acceptance.mjs";

const complete = { type: "complete" };
const final = [{ type: "delta", content: "Finished the turn." }, complete];
const call = (name, args, callId) => ({ type: "tool-call", name, argumentsRaw: JSON.stringify(args), callId });
const batch = (...calls) => [...calls, complete];
const hash = (text) => createHash("sha256").update(text).digest("hex");
const run = (command, args = [], cwd = ".") => call("run", { command, args, cwd });
const toolResults = (events) => events.filter(({ type }) => type === "tool-result").map(({ data }) => JSON.parse(data.result));
const allow = () => "allow";

async function fixture(t) {
  const directory = await makeDtoFixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function turn(workspace, scripts, options = {}, profile = { kind: "personal" }, store) {
  const provider = new ScriptedProvider(scripts);
  const app = await createCodingApplication({ workspace, profile, provider, store });
  const outcome = await app.runTurn({ instruction: "Exercise the coding loop.", sessionId: "test", model: "scripted", ...options });
  const events = await app.store.readSession("test", outcome.turnId);
  return { outcome, events, results: toolResults(events), provider };
}

test("steering is journaled in order and enters only the next request as user input", async (t) => {
  const pending = [];
  const applied = [];
  const notes = ["Focus on account.ts.", "Do not edit files."];
  const { outcome, events, provider } = await turn(await fixture(t), [
    batch(call("read", { path: "src/account.ts" })), final,
  ], {
    onEvent(event) { if (event.type === "model-round" && event.data.round === 1) pending.push(...notes); },
    takeSteering: () => pending.splice(0),
    onSteeringApplied: (count) => applied.push(count),
  });
  assert.equal(outcome.status, "completed");
  assert.equal(provider.requests.length, 2);
  assert.deepEqual(applied, [2]);
  const guidance = (request) => request.messages.filter(({ content }) => content.startsWith("User guidance for this turn:"));
  assert.deepEqual(guidance(provider.requests[0]), []);
  assert.deepEqual(guidance(provider.requests[1]), notes.map((message) => ({
    role: "user", content: `User guidance for this turn:\n${message}`,
  })));
  const recorded = events.filter(({ type }) => type === "steering");
  assert.deepEqual(recorded.map(({ data }) => data.message), notes);
  assert.ok(recorded.every((event) => validateRunEvent(event)));
});

test("scripted DTO turn succeeds with exactly four built-ins and no add-ons", async (t) => {
  const directory = await fixture(t);
  const starting = await snapshot(directory);
  const read = changedFiles.map((path) => call("read", { path }));
  const changes = [
    ["src/account.ts", "  displayName: string;", "  displayName: string;\n  locale?: string;"],
    ...["src/profile.ts", "src/notification.ts"].map((path) => [path, "return account.displayName;", "return account.locale ?? account.displayName;"]),
    ["src/profile.test.ts", starting["src/profile.test.ts"], starting["src/profile.test.ts"] +
      '\ntest("both consumers use locale when present", () => {\n  const localized = { ...account, locale: "pt-PT" };\n  assert.equal(profileLabel(localized), "pt-PT");\n  assert.equal(notificationRecipient(localized), "pt-PT");\n});\n'],
  ];
  const provider = new ScriptedProvider([
    batch(call("search", { path: "src", query: "AccountDto" })),
    batch(...read),
    batch(...changes.map(([path, oldText, newText]) => call("patch", { path, expectedHash: hash(starting[path]), oldText, newText }))),
    batch(run("npm", ["test"])),
    [{ type: "delta", content: "Updated " }, { type: "delta", content: "the DTO; npm test passed." }, complete],
  ]);
  const { turn: outcome, events, before, after } = await acceptDto(directory, provider, "scripted");
  assert.equal(outcome.answer, "Updated the DTO; npm test passed.");
  assert.equal(before["USER-NOTE.txt"], after["USER-NOTE.txt"]);
  for (const [path, oldText, newText] of changes) assert.equal(after[path], starting[path].replace(oldText, newText));
  for (const request of provider.requests) {
    assert.deepEqual(request.tools.map(({ name }) => name), ["read", "search", "patch", "write", "mkdir", "run"]);
    assert.equal(request.messages.some(({ content }) => /line.count/i.test(content)), false);
  }
  const history = provider.requests.at(-1).messages;
  for (const tool of history.filter(({ role }) => role === "tool")) {
    assert.ok(history.some(({ role, toolCallId }) => role === "assistant" && toolCallId === tool.toolCallId));
  }
  for (const event of events) assert.ok(validateRunEvent(event), JSON.stringify(validateRunEvent.errors));
  for (const result of events.filter(({ type }) => type === "tool-result")) {
    const intent = events.findIndex(({ type, callId }) => type === "tool-intent" && callId === result.callId);
    assert.ok(intent >= 0 && intent < events.indexOf(result));
  }
});

test("a stale edit after approval does not override the user's change; exact edit preserves CRLF and supports creation", async (t) => {
  const directory = await fixture(t);
  const text = "first\r\nmiddle\r\nlast\r\n";
  await writeFile(join(directory, "local.txt"), text);
  await writeFile(join(directory, "bom.txt"), "\uFEFFbefore");
  const patch = (expectedHash) => call("patch", { path: "local.txt", expectedHash, oldText: "middle\n", newText: "updated\n" });
  const userEdit = text.replace("last", "user edit");
  let approvals = 0;
  const { results, outcome } = await turn(directory, [
    batch(patch(hash(text))), batch(patch(hash(userEdit))),
    batch(call("patch", { path: "created.txt", expectedHash: null, oldText: "", newText: "new\n" }),
      call("patch", { path: "bom.txt", expectedHash: hash("\uFEFFbefore"), oldText: "\uFEFFbefore", newText: "after" })),
    final,
  ], {
    approve: async ({ target }) => {
      if (target.path === "local.txt" && ++approvals === 1) await writeFile(join(directory, "local.txt"), userEdit);
      return "allow";
    },
  }, { kind: "personal", approveWrites: true });
  assert.equal(results[0].code, "stale_file");
  assert.deepEqual(results[1].diff, { startLine: 2, offset: 7, before: "middle\r\n", after: "updated\r\n" });
  assert.equal(await readFile(join(directory, "local.txt"), "utf8"), "first\r\nupdated\r\nuser edit\r\n");
  assert.equal(await readFile(join(directory, "created.txt"), "utf8"), "new\n");
  assert.equal(await readFile(join(directory, "bom.txt"), "utf8"), "\uFEFFafter");
  assert.equal(outcome.status, "completed");
});

test("workspace scope, links, excluded paths, ambiguous preimages, and bounded outputs", async (t) => {
  const directory = await fixture(t);
  const external = await mkdtemp(join(tmpdir(), "vain-outside-"));
  t.after(() => rm(external, { recursive: true, force: true }));
  await writeFile(join(external, "dummy.txt"), "outside");
  await symlink(external, join(directory, "escape"));
  await link(join(external, "dummy.txt"), join(directory, "hard.txt"));
  await mkdir(join(directory, "node_modules"));
  await writeFile(join(directory, "node_modules/dependency.txt"), "excluded");
  await writeFile(join(directory, "a.txt"), "abcabcabc");
  await writeFile(join(directory, "binary.txt"), Buffer.from([0]));
  await writeFile(join(directory, "many.txt"), "needle\n".repeat(9000));
  const { results } = await turn(directory, [batch(
    call("read", { path: "../dummy.txt" }), call("read", { path: join(external, "dummy.txt") }),
    call("read", { path: "escape/dummy.txt" }), call("read", { path: "hard.txt" }),
    call("read", { path: "node_modules/dependency.txt" }), call("read", { path: "binary.txt" }),
    call("read", { path: "many.txt", endLine: 9000 }), call("search", { path: "many.txt", query: "needle" }),
    call("patch", { path: "a.txt", expectedHash: hash("abcabcabc"), oldText: "abc", newText: "changed" }),
    call("search", {}),
  ), final]);
  assert.deepEqual(results.slice(0, 6).map(({ code }) => code),
    ["outside_workspace", "outside_workspace", "unsafe_path", "unsafe_path", "ignored_path", "binary_file"]);
  assert.ok(results[6].truncated && Buffer.byteLength(results[6].content) <= 12 * 1024);
  assert.ok(results[7].truncated && results[7].entries.length === 100);
  assert.equal(results[8].code, "ambiguous_preimage");
  assert.ok(!results[9].entries.some(({ path }) => /^(escape|hard|node_modules)/.test(path)));
  assert.equal(await readFile(join(directory, "a.txt"), "utf8"), "abcabcabc");
});

test("the hash of an existing empty file permits an empty preimage, but not creation", async (t) => {
  const directory = await fixture(t);
  const filename = join(directory, "placeholder.txt");
  await writeFile(filename, "");
  const edit = (expectedHash, newText) => call("patch", { path: "placeholder.txt", expectedHash, oldText: "", newText });
  const { results } = await turn(directory, [batch(edit(null, "must not create"),
    edit(hash(""), "filled"), edit(hash("filled"), "must not insert")), final]);
  assert.equal(results[0].code, "stale_file");
  assert.equal(results[1].created, false);
  assert.equal(results[1].diff.before, "");
  assert.equal(results[2].code, "invalid_preimage");
  assert.equal(await readFile(filename, "utf8"), "filled");
});

test("policy denies remote work inference and commands/writes without approval or grants", async (t) => {
  const directory = await fixture(t);
  const provider = new OllamaProvider({ baseUrl: "https://example.invalid" });
  provider.stream = () => assert.fail("denied provider must not receive context");
  const app = await createCodingApplication({ workspace: directory, profile: { kind: "work" }, provider });
  const remote = await app.runTurn({ sessionId: "test", model: "mock", instruction: "Do not send", approve: allow });
  assert.equal(remote.reason, "provider_denied");
  const profile = { kind: "personal", grants: { capabilities: [
    { type: "write", pathPattern: join(await realpath(directory), "src") }, { type: "run", commandName: "node" },
  ] } };
  const first = await turn(directory, [batch(
    call("patch", { path: "denied.txt", expectedHash: null, oldText: "", newText: "forbidden" }),
    run("npm", ["test"]), run("node", ["--version"]),
  ), final], { approve: () => "deny" }, profile);
  assert.deepEqual(first.results.map(({ code }) => code), ["denied", "denied", "denied"]);
  assert.deepEqual(first.events.filter(({ type }) => type === "approval").map(({ data }) => data.decision), ["pending", "deny"]);
  assert.equal(first.events.some(({ type }) => type === "tool-intent"), false);
  assert.equal(first.outcome.reason, "unresolved_tool_failures");
  await assert.rejects(() => readFile(join(directory, "denied.txt")), { code: "ENOENT" });
});

test("allowedCommands run without an approval prompt; unlisted commands still prompt", { skip: process.platform === "win32" }, async (t) => {
  const directory = await fixture(t);
  execFileSync("git", ["init", directory]);
  const profile = { kind: "personal", allowedCommands: ["git"] };
  const allowed = await turn(directory, [batch(run("git", ["status"])), final], {
    approve: () => { throw new Error("allowedCommands must skip the approval prompt"); },
  }, profile);
  assert.equal(allowed.outcome.status, "completed");
  assert.equal(allowed.events.some(({ type }) => type === "approval"), false);
  assert.equal(allowed.results[0].ok, true);

  const denied = await turn(directory, [batch(run("node", ["--version"])), final], { approve: () => "deny" }, profile);
  assert.deepEqual(denied.events.filter(({ type }) => type === "approval").map(({ data }) => data.decision), ["pending", "deny"]);
  assert.equal(denied.results[0].code, "denied");
  assert.equal(denied.outcome.reason, "unresolved_tool_failures");
});

test("malformed and incomplete calls, duplicate IDs, repeated failures and budgets", async (t) => {
  const directory = await fixture(t);
  const create = call("patch", { path: "untouched.txt", expectedHash: null, oldText: "", newText: "no" });
  const malformed = { type: "tool-call", name: "patch", argumentsRaw: '{"path":' };
  const incomplete = await turn(directory, [[create, malformed]]);
  assert.equal(incomplete.outcome.reason, "truncated");
  assert.equal(incomplete.results.length, 0);
  const replay = await turn(directory, [batch({ ...create, callId: "one" }, { ...create, callId: "one" })]);
  assert.equal(replay.outcome.reason, "duplicate_call_id");
  assert.equal(replay.results.length, 0);
  const invalid = await turn(directory, [
    batch(malformed, call("read", { path: 3 }), call("unregistered", {})), batch(malformed), final,
  ]);
  assert.deepEqual(invalid.results.map(({ code }) => code), ["malformed_arguments", "invalid_arguments", "unknown_tool", "malformed_arguments"]);
  assert.equal(invalid.outcome.reason, "repeated_tool_failure");
  const limited = await turn(directory, [batch(create, create), final], { budget: { toolCalls: 1 } });
  assert.equal(limited.outcome.reason, "tool_call_budget");
  assert.equal(limited.results.length, 0);
  const rounds = await turn(directory, [batch(call("read", { path: "src/account.ts" })), final], { budget: { modelRounds: 1 } });
  assert.equal(rounds.outcome.reason, "model_round_budget");
  assert.equal(rounds.provider.requests.length, 1);
  assert.deepEqual(rounds.provider.requests[0].tools, []);
  assert.equal(rounds.results.length, 0);
  await assert.rejects(() => readFile(join(directory, "untouched.txt")), { code: "ENOENT" });
});

test("unchanged inspections trigger a tool-free partial conclusion", async (t) => {
  const directory = await fixture(t);
  const read = batch(call("read", { path: "src/account.ts" }));
  const { outcome, results, provider } = await turn(directory, [read, read, read, read, read, final]);
  assert.equal(outcome.status, "blocked");
  assert.equal(outcome.reason, "stagnant_inspection");
  assert.equal(results.length, 5);
  assert.deepEqual(provider.requests.at(-1).tools, []);
  assert.match(provider.requests.at(-1).messages[0].content, /Report actual edits, command outcomes/);
  assert.doesNotMatch(provider.requests.at(-1).messages[0].content, /chat-only mode/);
  assert.match(provider.requests[3].messages[0].content, /repeated unchanged/);
});

test("mixed rounds with repeated inspections receive guidance before the tool budget runs out", async (t) => {
  const directory = await fixture(t);
  const read = (path) => call("read", { path });
  const { outcome, provider } = await turn(directory, [
    batch(read("src/account.ts")),
    batch(read("src/account.ts"), read("src/profile.ts")),
    batch(read("src/account.ts"), read("src/notification.ts")),
    final,
  ]);
  assert.equal(outcome.status, "completed");
  assert.match(provider.requests.at(-1).messages[0].content, /2; 123 tool calls left/);
  assert.ok(provider.requests.at(-1).tools.length > 0);
});

test("the host stops mixed inspection loops before exhausting tool calls", async (t) => {
  const directory = await fixture(t);
  const read = (path) => call("read", { path });
  const first = read("src/account.ts");
  const mixed = [];
  for (let index = 0; index < 6; index++) {
    const path = `src/fresh-${index}.ts`;
    await writeFile(join(directory, path), `export const value = ${index};\n`);
    mixed.push(batch(first, read(path)));
  }
  const { outcome, results, provider } = await turn(directory, [batch(first), ...mixed, final]);
  assert.equal(outcome.status, "blocked");
  assert.equal(outcome.reason, "stagnant_inspection");
  assert.equal(results.length, 13);
  assert.ok(results.length < 32);
  assert.deepEqual(provider.requests.at(-1).tools, []);
});

test("repeated root listings give the model one read-only recovery round", async (t) => {
  const directory = await fixture(t);
  const listing = batch(call("search", {}));
  const { outcome, provider, results } = await turn(directory, [
    listing, listing, listing, listing, listing,
    batch(call("read", { path: "src/account.ts" })), final,
  ]);
  assert.equal(outcome.status, "completed");
  assert.deepEqual(provider.requests[5].tools.map(({ name }) => name), ["read"]);
  assert.ok(provider.requests.at(-1).tools.some(({ name }) => name === "search"));
  assert.equal(results.length, 6);
});

test("the recovery round cannot dispatch another root listing", async (t) => {
  const directory = await fixture(t);
  const listing = batch(call("search", {}));
  const { outcome, provider, results } = await turn(directory, [
    listing, listing, listing, listing, listing, listing, final,
  ]);
  assert.equal(outcome.reason, "stagnant_inspection");
  assert.deepEqual(provider.requests[5].tools.map(({ name }) => name), ["read"]);
  assert.deepEqual(provider.requests.at(-1).tools, []);
  assert.equal(results.length, 5);
});

test("recovery requires fresh read evidence before restoring other tools", async (t) => {
  const directory = await fixture(t);
  const read = (path) => call("read", { path });
  const listing = batch(call("search", {}));
  for (const [label, attempt, executed] of [
    ["missing file", batch(read("src/does-not-exist.ts")), 1],
    ["repeated read", batch(read("src/account.ts")), 1],
    ["mixed batch", batch(read("src/profile.ts"), call("search", {})), 0],
  ]) {
    const { outcome, provider, results } = await turn(directory, [
      batch(read("src/account.ts")), listing, listing, listing, listing, listing, attempt, final,
    ]);
    assert.equal(outcome.reason, "stagnant_inspection", label);
    assert.deepEqual(provider.requests[6].tools.map(({ name }) => name), ["read"], label);
    assert.deepEqual(provider.requests.at(-1).tools, [], label);
    assert.equal(results.length, 6 + executed, label);
  }
});

test("provider idle timeout is distinct from the active turn deadline", async (t) => {
  const directory = await fixture(t);
  const provider = new ScriptedProvider([]);
  provider.stream = async function* () { await new Promise(() => {}); };
  const app = await createCodingApplication({ workspace: directory, profile: { kind: "personal" }, provider });
  const outcome = await app.runTurn({ instruction: "wait", model: "scripted", sessionId: "idle",
    budget: { providerIdleMs: 25, maxActiveMs: 1000 } });
  assert.equal(outcome.reason, "provider_idle_timeout");
  assert.match(outcome.answer, /Turn incomplete/);
});

test("active budget survives synthetic productive work beyond 180 seconds", async (t) => {
  const directory = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const provider = new ScriptedProvider([]);
  provider.stream = async function* () {
    for (let i = 0; i < 7; i++) {
      now += 30_000;
      t.mock.timers.tick(30_000);
      yield { type: "delta", content: "." };
    }
    yield { type: "complete", usage: { input: 5, output: 7 } };
  };
  const app = await createCodingApplication({ workspace: directory, profile: { kind: "local" }, provider });
  const outcome = await app.runTurn({ instruction: "Investigate patiently", sessionId: "long", model: "scripted" });
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.diagnostics.activeMs, 210_000);
  assert.equal(outcome.diagnostics.inferenceMs, 210_000);
  assert.equal(outcome.diagnostics.firstOutputMs, 30_000);
  assert.deepEqual(outcome.usage, { input: 5, output: 7, reportedRounds: 1 });
});

test("continuous output is capped by active time; waiting for human approval is not", async (t) => {
  const directory = await fixture(t);
  const approved = await turn(directory, [batch(call("write", { path: "approved.txt", content: "authorized" })), final], {
    budget: { maxActiveMs: 200 }, approve: async () => { await delay(240); return "allow"; },
  }, { kind: "personal", approveWrites: true });
  assert.equal(approved.outcome.status, "completed");
  assert.ok(approved.outcome.diagnostics.approvalMs >= 230);
  assert.ok(approved.outcome.diagnostics.activeMs < 200);
  assert.ok(approved.outcome.diagnostics.durationMs > 200);
  assert.equal(await readFile(join(directory, "approved.txt"), "utf8"), "authorized");

  const provider = new ScriptedProvider([]);
  provider.stream = async function* (_, signal) {
    while (!signal.aborted) {
      await delay(15, undefined, { signal });
      yield { type: "delta", content: "." };
    }
  };
  const app = await createCodingApplication({ workspace: directory, profile: { kind: "local" }, provider });
  const outcome = await app.runTurn({ instruction: "Bound the loop", sessionId: "infinite", model: "scripted",
    budget: { providerIdleMs: 100, maxActiveMs: 220 } });
  assert.equal(outcome.reason, "active_time_budget");
  assert.match(outcome.answer, /^\.+\n\nTurn incomplete/);
});

test("hidden thinking frames and buffered tool fragments keep real adapters active without leaking reasoning", async (t) => {
  const directory = await fixture(t);
  const wire = (frames) => async () => new Response(new ReadableStream({
    async pull(controller) {
      await delay(30);
      const frame = frames.shift();
      if (frame) controller.enqueue(new TextEncoder().encode(frame));
      else controller.close();
    },
  }));
  const thinking = Array.from({ length: 5 }, () => JSON.stringify({ message: { thinking: "hidden-fixture" } }) + "\n");
  const ollama = new OllamaProvider();
  const ollamaStream = ollama.stream.bind(ollama);
  ollama.stream = (request, signal, _fetcher, activity) => ollamaStream(request, signal,
    wire([...thinking, '{"message":{"content":"Done"},"done":true}\n']), activity);
  const first = await createCodingApplication({ workspace: directory, profile: { kind: "local" }, provider: ollama });
  const outcome = await first.runTurn({ instruction: "Inspect", sessionId: "thinking", model: "fixture",
    budget: { maxActiveMs: 2000, providerIdleMs: 120 } });
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.answer, "Done");
  assert.ok(outcome.diagnostics.firstOutputMs > 120);
  assert.doesNotMatch(JSON.stringify(await first.store.readSession("thinking", outcome.turnId)), /hidden-fixture/);

  const splash = new SplashProvider();
  const splashStream = splash.stream.bind(splash);
  const frame = (delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n`;
  const callFrames = [
    frame({ tool_calls: [{ index: 0, id: "fixture", function: { name: "read", arguments: '{"path":' } }] }),
    ...['"', "src/", "account.ts", '"}'].map((fragment) =>
      frame({ tool_calls: [{ index: 0, function: { arguments: fragment } }] })),
    "data: [DONE]\n",
  ];
  let requests = 0;
  splash.stream = (request, signal, _fetcher, activity) => splashStream(request, signal,
    wire(requests++ === 0 ? callFrames : [frame({ content: "Read it" }), "data: [DONE]\n"]), activity);
  const second = await createCodingApplication({ workspace: directory, profile: { kind: "local" }, provider: splash });
  const read = await second.runTurn({ instruction: "Inspect", sessionId: "fragments", model: "fixture",
    budget: { maxActiveMs: 2000, providerIdleMs: 120 } });
  assert.equal(read.status, "completed");
  assert.equal(read.calls, 1);
  assert.equal(toolResults(await second.store.readSession("fragments", read.turnId))[0].path, "src/account.ts");
});

test("late provider activity after cancellation cannot rearm a timer or enter the journal", async (t) => {
  const directory = await fixture(t);
  const provider = new ScriptedProvider([]);
  const started = Promise.withResolvers(), late = Promise.withResolvers(), drained = Promise.withResolvers();
  provider.stream = async function* (_request, _signal, _fetcher, onActivity) {
    try {
      started.resolve();
      await late.promise; // deliberately ignores the transport signal
      onActivity();
      yield { type: "delta", content: "late output" };
    } finally { drained.resolve(); }
  };
  const app = await createCodingApplication({ workspace: directory, profile: { kind: "local" }, provider });
  const controller = new AbortController();
  const result = app.runTurn({ instruction: "Cancel safely", sessionId: "late", model: "scripted",
    budget: { providerIdleMs: 917 }, signal: controller.signal });
  await started.promise;
  controller.abort();
  const outcome = await result;
  assert.equal(outcome.status, "cancelled");
  const timer = t.mock.method(globalThis, "setTimeout");
  late.resolve();
  await drained.promise;
  assert.ok(timer.mock.calls.every(({ arguments: args }) => args[1] !== 917));
  const events = await app.store.readSession("late", outcome.turnId);
  assert.equal(events.at(-1).type, "complete");
  assert.ok(!events.some(({ type }) => type === "delta"));
});

test("a command deadline waits for process-group cleanup and records the actual exit", { skip: process.platform === "win32" }, async (t) => {
  const directory = await fixture(t);
  const { outcome, results } = await turn(directory, [
    batch(run("node", ["-e", "console.log('started'); setInterval(() => {}, 1000)"])), final,
  ], { budget: { commandTimeoutMs: 250 }, approve: allow });
  assert.equal(results[0].code, "command_timeout");
  assert.match(results[0].stdout, /started/);
  assert.equal(results[0].signal, "SIGTERM");
  assert.equal(outcome.reason, "unresolved_tool_failures");
});

test("cooperative tool deadline produces a failed result before another model request", async () => {
  const provider = new ScriptedProvider([batch(call("slow", {})), final]);
  const store = new InMemorySessionStore();
  const outcome = await runCodingTurn({ instruction: "Run the fixture", sessionId: "timeout", model: "scripted",
    budget: { toolTimeoutMs: 30 } }, {
    store, provider, providerDecision: "allow", providerTarget: {}, decide: allow, workspace: ".", profile: "local",
    modelBudget: { contextTokens: 16000, reserveTokens: 1000 },
    tools: () => [{ definition: { name: "slow", description: "fixture", inputSchema: { type: "object" } },
      prepare: () => ({ request: {}, target: {}, execute: async (signal) => { await delay(1000, undefined, { signal }); } }) }],
  });
  assert.equal(outcome.reason, "unresolved_tool_failures");
  const [result] = toolResults(await store.readSession("timeout", outcome.turnId));
  assert.equal(result.code, "tool_timeout");
  assert.ok(provider.requests.at(-1).messages.some(({ role, content }) => role === "tool" && content.includes("tool_timeout")));
});

test("an alternative positive read resolves an exploratory miss, not a path stated in the request", async (t) => {
  const directory = await fixture(t);
  const scripts = [batch(call("read", { path: "src/guessed.ts" })), batch(call("read", { path: "src/account.ts" })), final];
  const exploratory = await turn(directory, scripts);
  assert.equal(exploratory.outcome.status, "completed");
  assert.equal(exploratory.results[0].code, "missing_path");
  assert.equal(exploratory.outcome.diagnostics.recoveries, 1);
  assert.equal(exploratory.outcome.diagnostics.failures, 1);
  const required = await turn(directory, scripts, { instruction: "Read the required src/guessed.ts file" });
  assert.equal(required.outcome.reason, "unresolved_tool_failures");
});

test("alternating repeated inspections stop, but new ranges and changed bytes are progress", async (t) => {
  const directory = await fixture(t);
  const reads = (startLine, endLine) => batch(call("read", { path: "src/account.ts", startLine, endLine }));
  const search = batch(call("search", { path: "src", query: "AccountDto" }));
  const repeated = await turn(directory, [reads(1, 1), search, reads(1, 1), search, reads(1, 1), search, final]);
  assert.equal(repeated.outcome.reason, "stagnant_inspection");
  assert.equal(repeated.outcome.diagnostics.repeatedInspections, 4);
  const ranges = await turn(directory, [reads(1, 1), reads(2, 2), reads(3, 3), final], { budget: { maxStagnantRounds: 1 } });
  assert.equal(ranges.outcome.status, "completed");
  assert.equal(ranges.outcome.diagnostics.repeatedInspections, 0);

  const path = join(directory, "src/account.ts");
  const old = await readFile(path, "utf8");
  const updated = await turn(directory, [reads(1, 1), reads(1, 1), final], {
    budget: { maxStagnantRounds: 1 },
    onEvent({ type, data }) { if (type === "model-round" && data.round === 2) writeFileSync(path, old + "// changed externally\n"); },
  });
  assert.equal(updated.outcome.status, "completed");
});

test("changing search arguments without finding new evidence does not evade anti-loop", async (t) => {
  const directory = await fixture(t);
  const empty = Array.from({ length: 5 }, (_, i) =>
    batch(call("search", { path: "src", query: `not-in-fixture-${i}` })));
  const { outcome, results, provider } = await turn(directory, [...empty, empty[0]]);
  assert.equal(outcome.reason, "stagnant_inspection");
  assert.equal(outcome.diagnostics.stagnantRounds, 4);
  assert.equal(outcome.diagnostics.repeatedInspections, 4);
  assert.ok(results.every(({ entries }) => entries.length === 0));
  assert.equal(results.length, 5);
  assert.match(provider.requests[4].messages[0].content, /Choose a different strategy/);
  assert.deepEqual(provider.requests[5].tools, []);
});

test("command-only loops stop, but rerunning the same check after an edit is progress", async (t) => {
  const directory = await fixture(t);
  const check = run("npm", ["test"]);
  const edit = call("write", { path: "new-note.txt", content: "fixture\n" });
  const { outcome, results, provider } = await turn(directory, [
    batch(check), batch(edit), batch(check), batch(check), batch(check), batch(check),
  ], { budget: { maxStagnantRounds: 2 }, approve: allow });
  assert.deepEqual(results.map(({ ok }) => ok), [true, true, true, true, true]);
  assert.equal(outcome.reason, "stagnant_inspection");
  assert.equal(outcome.diagnostics.stagnantRounds, 2);
  assert.equal(outcome.diagnostics.repeatedInspections, 0);
  assert.deepEqual(provider.requests.at(-1).tools, []);
});

test("an empty model round is blocked with a diagnostic and never advances a queued turn", async (t) => {
  const directory = await fixture(t);
  const provider = new ScriptedProvider([[{ type: "delta", content: "" }, { type: "complete" }]]);
  const app = await createCodingApplication({ workspace: directory, profile: { kind: "local" }, provider });
  t.after(() => app.close());
  const result = await app.runTurn({ sessionId: "empty", model: "fixture", instruction: "Try empty response", approve: allow });
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "empty_response");
  assert.equal(provider.requests.length, 1);
  assert.deepEqual(result.results ?? [], []);
});

test("a verified create supersedes an earlier missing read and completes the turn", async (t) => {
  const directory = await fixture(t);
  const { outcome, results } = await turn(directory, [
    batch(call("read", { path: "cavalos.md" })),
    batch(call("patch", { path: "cavalos.md", expectedHash: null, oldText: "", newText: "# Cavalos\n\n- one\n- two" })),
    batch(call("read", { path: "cavalos.md" })), final,
  ], { approve: allow });
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.reason, "final_answer");
  assert.equal(results[0].code, "missing_path");
  assert.equal(results[1].created, true);
  assert.equal(results[1].verified, true);
  assert.equal(results[2].ok, true);
  assert.equal(await readFile(join(directory, "cavalos.md"), "utf8"), "# Cavalos\n\n- one\n- two");
});

test("an unrecovered missing read still blocks the turn", async (t) => {
  const directory = await fixture(t);
  const { outcome, results } = await turn(directory, [
    batch(call("read", { path: "never-created.md" })), final,
  ], { approve: allow });
  assert.equal(outcome.status, "blocked");
  assert.equal(outcome.reason, "unresolved_tool_failures");
  assert.equal(results[0].code, "missing_path");
  await assert.rejects(() => readFile(join(directory, "never-created.md")), { code: "ENOENT" });
});

test("write creates a new file and refuses to overwrite an existing one", async (t) => {
  const directory = await fixture(t);
  const create = await turn(directory, [
    batch(call("read", { path: "cavalos.md" })),
    batch(call("write", { path: "cavalos.md", content: "# Cavalos\n\n- one" })), final,
  ], { approve: allow });
  assert.equal(create.outcome.status, "completed");
  assert.equal(create.outcome.reason, "final_answer");
  assert.equal(create.results[0].code, "missing_path");
  assert.equal(create.results[1].created, true);
  assert.equal(create.results[1].verified, true);
  assert.equal(await readFile(join(directory, "cavalos.md"), "utf8"), "# Cavalos\n\n- one");
  const existing = (await snapshot(directory))["src/account.ts"];
  const refuse = await turn(directory, [
    batch(call("write", { path: "src/account.ts", content: "overwritten" })), final,
  ], { approve: allow });
  assert.equal(refuse.results[0].code, "stale_file");
  assert.equal(await readFile(join(directory, "src/account.ts"), "utf8"), existing);
});

test("write to an existing binary file fails as stale without reading it", async (t) => {
  const directory = await fixture(t);
  await writeFile(join(directory, "data.bin"), Buffer.from([0, 1, 0, 2, 0, 255]));
  const { outcome, results } = await turn(directory, [
    batch(call("write", { path: "data.bin", content: "text" })), final,
  ], { approve: allow });
  assert.equal(results[0].code, "stale_file");
  assert.deepEqual(await readFile(join(directory, "data.bin")), Buffer.from([0, 1, 0, 2, 0, 255]));
  assert.equal(outcome.status, "blocked");
});

test("nonzero command result includes bounded stdout/stderr, cwd and exit code, not success", { skip: process.platform === "win32" }, async (t) => {
  const directory = await fixture(t);
  const { outcome, events, results } = await turn(directory, [
    batch(run("node", ["-e", "process.stdout.write('o'.repeat(15000)); process.stderr.write('oops'); process.exitCode = 7;"], "src")), final,
  ], { approve: allow });
  const [result] = results;
  assert.equal(result.exitCode, 7);
  assert.equal(result.cwd, join(await realpath(directory), "src"));
  assert.equal(result.stderr, "oops");
  assert.equal(result.stdout.length, 8192);
  assert.equal(result.truncated.stdout, true);
  assert.ok(events.some(({ type, data }) => type === "tool-output" && data.channel === "stderr"));
  assert.equal(outcome.status, "blocked");
});

test("a failed launch reports no process exit status", { skip: process.platform === "win32" }, async (t) => {
  const directory = await fixture(t);
  const { results } = await turn(directory, [batch(run("vain-m4-nonexistent-command")), final], { approve: allow });
  assert.equal(results[0].code, "spawn_error");
  assert.equal(results[0].exitCode, null);
  assert.equal(results[0].signal, null);
});

test("work commands actually run on macOS, with external reads, workspace writes and network blocked", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const directory = await fixture(t);
  const outside = await mkdtemp(join(tmpdir(), "vain-restricted-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const sentinel = join(outside, "unrelated.txt");
  await writeFile(sentinel, "synthetic");
  const server = createServer((socket) => socket.end());
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  await symlink(sentinel, join(directory, "outside-link"));
  await mkdir(join(directory, ".ssh"));
  for (const path of [".env.fixture", ".ENV.UPPERCASE", ".npmrc", ".ssh/synthetic"]) await writeFile(join(directory, path), "synthetic");
  await writeFile(join(directory, "sandbox.mjs"), `
    import assert from "node:assert/strict";
    import { readFileSync, writeFileSync } from "node:fs";
    import { createConnection } from "node:net";
    assert.match(readFileSync("src/account.ts", "utf8"), /AccountDto/);
    for (const path of [process.argv[2], "outside-link", ".env.fixture", ".ENV.UPPERCASE", ".npmrc", ".ssh/synthetic"]) {
      assert.throws(() => readFileSync(path), { code: "EPERM" });
    }
    assert.throws(() => writeFileSync("forbidden.txt", "no"), { code: "EPERM" });
    const socket = createConnection({ port: Number(process.argv[3]), host: "127.0.0.1" });
    const failure = await new Promise((resolve, reject) => socket.once("error", resolve).once("connect", () => {
      socket.destroy(); reject(new Error("network connection unexpectedly allowed"));
    }));
    assert.ok(["EACCES", "EPERM"].includes(failure.code));
    console.log("restricted checks passed");
  `);
  const { outcome, results } = await turn(directory, [
    batch(run("node", ["sandbox.mjs", sentinel, `${server.address().port}`])),
    batch(run("npm", ["test"])), final,
  ], { approve: allow }, { kind: "work" });
  assert.equal(results[0].exitCode, 0, JSON.stringify(results[0]));
  assert.match(results[0].stdout, /restricted checks passed/);
  assert.equal(results[1].exitCode, 0, JSON.stringify(results[1]));
  assert.match(results[1].stdout, /(?:#|ℹ) pass 1/);
  assert.equal(outcome.status, "completed");
  await assert.rejects(() => readFile(join(directory, "forbidden.txt")), { code: "ENOENT" });
});

test("restricted execution has no fallback on an unsupported platform", {
  skip: process.platform === "darwin" || restrictedCandidate(),
}, async (t) => {
  const directory = await fixture(t);
  const { outcome, results } = await turn(directory, [batch(run("node", ["--version"])), final],
    { approve: allow }, { kind: "work" });
  assert.equal(results[0].code, "sandbox_unavailable");
  assert.equal(results[0].exitCode, null);
  assert.equal(outcome.status, "blocked");
});

test("cancellation during approval never executes, and a hung provider respects the wall clock budget", async (t) => {
  const directory = await fixture(t);
  const controller = new AbortController();
  const prior = await turn(directory, [batch(run("node", ["--version"]))], {
    signal: controller.signal,
    approve() { controller.abort(); return new Promise(() => {}); },
  });
  assert.equal(prior.outcome.status, "cancelled");
  assert.equal(prior.events.some(({ type }) => type === "tool-intent"), false);
  const provider = new ScriptedProvider([]);
  provider.stream = async function* () { await new Promise(() => {}); };
  const app = await createCodingApplication({ workspace: directory, profile: { kind: "personal" }, provider });
  const timer = setTimeout(() => {}, 100);
  try {
    const outcome = await app.runTurn({ instruction: "wait", model: "scripted", sessionId: "hung", budget: { timeoutMs: 25 } });
    assert.equal(outcome.reason, "time_budget");
  } finally { clearTimeout(timer); }
});

test("cancellation interrupts parent and stubborn grandchild and journals the observed exit", { skip: process.platform === "win32" }, async (t) => {
  const directory = await fixture(t);
  const controller = new AbortController();
  await writeFile(join(directory, "child.mjs"), `
    import { spawn } from "node:child_process";
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); console.log(process.pid); setInterval(()=>{},1000)"], { stdio: "inherit" });
    setInterval(() => {}, 1000);
  `);
  let childPid;
  const { outcome, results } = await turn(directory, [batch(run("node", ["child.mjs"]))], {
    signal: controller.signal, approve: allow, budget: { timeoutMs: 5000 },
    onEvent(event) {
      if (event.type === "tool-output" && event.data.channel === "stdout") {
        childPid = Number.parseInt(event.data.text, 10);
        controller.abort();
      }
    },
  });
  assert.equal(outcome.status, "cancelled");
  assert.equal(results[0].code, "cancelled");
  assert.equal(results[0].signal, "SIGTERM");
  assert.ok(childPid > 0);
  let alive = true;
  for (let i = 0; i < 20 && alive; i++) {
    try { process.kill(childPid, 0); }
    catch (error) { if (error.code === "ESRCH") alive = false; else throw error; }
    if (alive && process.platform === "linux") {
      const stat = await readFile(`/proc/${childPid}/stat`, "utf8").catch(() => "");
      if (!stat || /\) Z /.test(stat)) alive = false;
    }
    if (alive) await delay(25);
  }
  assert.equal(alive, false);
});

test("intent persistence precedes the side effect using the supplied store", async (t) => {
  const directory = await fixture(t);
  const store = new InMemorySessionStore();
  const append = store.appendEvents.bind(store);
  store.appendEvents = async (session, id, events) => {
    if (events.some(({ type }) => type === "tool-intent")) {
      await assert.rejects(() => readFile(join(directory, "intent.txt")), { code: "ENOENT" });
      throw new Error("injected store failure");
    }
    await append(session, id, events);
  };
  const result = await turn(directory, [batch(call("patch",
    { path: "intent.txt", expectedHash: null, oldText: "", newText: "never written" })), final], {}, undefined, store);
  assert.equal(result.outcome.status, "failed");
  assert.equal(result.outcome.reason, "journal_error");
  await assert.rejects(() => readFile(join(directory, "intent.txt")), { code: "ENOENT" });
});
