import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir, mkdtemp, rm, symlink, link, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCodingApplication } from "../build/host/coding-application.js";
import { InMemorySessionStore } from "../build/host/composition.js";
import { ScriptedProvider } from "../build/providers/scripted-provider.js";
import { OllamaProvider } from "../build/providers/ollama-provider.js";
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
    assert.deepEqual(request.tools.map(({ name }) => name), ["read", "search", "patch", "write", "run"]);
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
  const limited = await turn(directory, [batch(create, create)], { budget: { toolCalls: 1 } });
  assert.equal(limited.outcome.reason, "tool_call_budget");
  assert.equal(limited.results.length, 0);
  const rounds = await turn(directory, [batch(call("read", { path: "src/account.ts" })), final], { budget: { modelRounds: 1 } });
  assert.equal(rounds.outcome.reason, "model_round_budget");
  assert.equal(rounds.provider.requests.length, 1);
  await assert.rejects(() => readFile(join(directory, "untouched.txt")), { code: "ENOENT" });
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
  skip: process.platform === "darwin" || process.platform === "win32",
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
