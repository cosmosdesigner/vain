import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const server = fileURLToPath(new URL("../build/ui-bridge/server.js", import.meta.url));
const provider = fileURLToPath(new URL("./fixtures/terminal-provider.mjs", import.meta.url));

function launch(script, args, cwd, home) {
  const child = spawn(process.execPath, [script, ...args], { cwd, env: {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home,
    NO_PROXY: "127.0.0.1", VAIN_SELF_KNOWLEDGE: "0",
  } });
  const lines = [];
  let diagnostics = "", exited = false;
  child.stderr.setEncoding("utf8").on("data", data => { diagnostics += data; });
  child.stdin.on("error", failure => { diagnostics += failure.message; });
  createInterface({ input: child.stdout }).on("line", line => lines.push(line));
  const exit = once(child, "close").then(result => { exited = true; return result; });
  const wait = async (find) => {
    const deadline = Date.now() + 7000;
    for (;;) {
      const result = find(lines);
      if (result !== undefined) return result;
      if (exited || Date.now() >= deadline) {
        assert.fail(`Timed out or child exited.\n${diagnostics}\n${lines.slice(-3).join("\n").slice(-5000)}`);
      }
      await delay(15);
    }
  };
  return {
    child, exit, wait,
    async dispose() {
      if (!exited) child.kill("SIGKILL");
      await exit;
    },
  };
}

function acp(child) {
  let id = 0;
  const send = payload => child.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
  return {
    notify: (method, params) => send({ method, params }),
    reply: (id, result) => send({ id, result }),
    permission: () => child.wait(lines => lines.map(line => JSON.parse(line))
      .find(message => message.method === "session/request_permission")),
    request(method, params) {
      const requestId = ++id;
      send({ id: requestId, method, params });
      return child.wait(lines => lines.map(line => JSON.parse(line)).find(message => message.id === requestId));
    },
    state(predicate) {
      return child.wait(lines => lines.map(line => JSON.parse(line))
        .find(message => message.method === "_vain/state" && predicate(message.params))?.params);
    },
  };
}

test("Toad bridge streams a real loopback turn, cancels and reopens its SQLite session", { timeout: 25_000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-toad-bridge-")));
  const children = [];
  try {
    const workspace = join(root, "workspace"), stateDir = join(root, "state");
    await mkdir(workspace);
    await mkdir(stateDir, { mode: 0o700 });
    const fixture = launch(provider, [], workspace, root);
    children.push(fixture);
    const port = await fixture.wait(lines => lines.find(line => /^\d+$/.test(line)));
    await writeFile(join(stateDir, "config.json"), JSON.stringify({ models: [{
      key: "fixture-auto", model: "fixture-auto", runtime: "ollama", endpoint: `http://127.0.0.1:${port}`,
      contextTokens: 131072, reserveTokens: 4096, evidence: "recorded PTY tool roundtrip", tested: ["read", "edit", "run"],
    }] }), { mode: 0o600 });

    async function open() {
      const child = launch(server, [workspace, stateDir, "personal", "fixture-auto"], workspace, root);
      children.push(child);
      const rpc = acp(child);
      const initialized = await rpc.request("initialize", { protocolVersion: 1 });
      assert.equal(initialized.result.protocolVersion, 1);
      const opened = await rpc.request("session/new", { cwd: workspace, mcpServers: [] });
      const { sessionId } = opened.result;
      assert.equal(typeof sessionId, "string");
      const act = async payload => {
        assert.deepEqual((await rpc.request("_vain/action", { sessionId, ...payload })).result, {});
      };
      return { child, rpc, sessionId, act };
    }

    const first = await open();
    const initial = await first.rpc.state(s => s.state === "idle");
    assert.equal(initial.workspace, workspace);
    assert.equal(initial.profile, "personal");
    assert.equal(initial.model, "fixture-auto");
    assert.equal(initial.permissions, 2);
    assert.equal(initial.session, undefined);
    assert.deepEqual(initial.rows, []);
    for (const command of ["/actions", "/help", "/sessions", "/models", "/mode", "/permissions", "/status"]) {
      assert.ok(initial.actions.includes(command));
    }
    assert.equal((await first.rpc.request("fs/read_text_file", { sessionId: first.sessionId })).error.code, -32601);
    assert.equal((await first.rpc.request("_vain/action", { sessionId: "stale", command: "/status" })).error.code, -32602);

    await first.act({ command: "/mode" });
    const modes = await first.rpc.state(s => s.sheet?.title.startsWith("Turn mode"));
    await first.act({ sheetId: modes.sheet.id, index: modes.sheet.choices.findIndex(label => label.startsWith("Ask")) });
    assert.equal((await first.rpc.request("_vain/action", { sessionId: first.sessionId, sheetId: modes.sheet.id, dismiss: true })).error.code, -32602);
    await first.rpc.state(s => s.mode === "ask" && !s.sheet);

    const prompt = (bridge, text) => bridge.rpc.request("session/prompt", {
      sessionId: bridge.sessionId, prompt: [{ type: "text", text }],
    });
    const answer = prompt(first, "Inspect streaming bridge fixture.");
    const partial = await first.rpc.state(s => s.state === "working" && s.rows.some(row =>
      row.kind === "assistant" && row.text.includes("stream frame 0") && !row.text.includes("stream frame 35")));
    assert.equal(partial.mode, "ask");
    assert.notEqual(partial.session, first.sessionId);
    assert.deepEqual((await answer).result, { stopReason: "end_turn" });
    const final = await first.rpc.state(s => s.state === "idle" && s.rows.some(row => row.text.includes("stream frame 35")));
    assert.equal(final.rows.find(row => row.kind === "assistant").id, partial.rows.find(row => row.kind === "assistant").id);
    assert.ok(final.session);
    assert.equal((await stat(join(stateDir, "sessions.sqlite"))).isFile(), true);
    first.child.child.stdin.end();
    assert.deepEqual(await first.child.exit, [0, null]);

    const second = await open();
    assert.notEqual(second.sessionId, first.sessionId);
    await second.act({ command: "/sessions" });
    const sessions = await second.rpc.state(s => s.sheet?.title.startsWith("Sessions"));
    const index = sessions.sheet.choices.findIndex(label => label.includes(final.session));
    assert.ok(index > 0);
    await second.act({ sheetId: sessions.sheet.id, index });
    await second.rpc.state(s => s.session === final.session && s.rows.some(row => row.text.includes("stream frame 35")));

    await second.act({ command: "/mode code" });
    const approvalTurn = prompt(second, "Run the presentation fixture");
    const approval = await second.rpc.permission();
    assert.equal(approval.params.sessionId, second.sessionId);
    assert.deepEqual(approval.params.options.map(({ optionId, kind }) => [optionId, kind]),
      [["deny", "reject_once"], ["allow", "allow_once"]]);
    assert.match(approval.params.toolCall.content[0].content.text, /Run "node --version"[\s\S]+"args":\s*\[\s*"--version"/);
    assert.equal((await second.rpc.state(s => s.state === "approval")).sheet, undefined);
    second.rpc.reply("stale-approval", { outcome: { outcome: "selected", optionId: "allow" } });
    assert.equal((await second.rpc.request("_vain/action", { sessionId: second.sessionId, command: "/status" })).error.code, -32000);
    second.rpc.reply(approval.id, { outcome: { outcome: "selected", optionId: "invalid" } });
    assert.deepEqual((await approvalTurn).result, { stopReason: "refusal" });
    await second.rpc.state(s => s.state === "idle" && s.rows.some(row => row.kind === "tool" && row.text === "denied"));

    await second.act({ command: "/sessions" });
    const fresh = await second.rpc.state(s => s.sheet?.title.startsWith("Sessions") && s.sheet.id !== sessions.sheet.id);
    await second.act({ sheetId: fresh.sheet.id, index: 0 });
    await second.act({ command: "/mode ask" });
    const cancelled = prompt(second, "Inspect streaming cancellation fixture.");
    await second.rpc.state(s => s.state === "working" && s.rows.some(row => row.text === "Inspect streaming cancellation fixture."));
    second.rpc.notify("session/cancel", { sessionId: second.sessionId });
    assert.deepEqual((await cancelled).result, { stopReason: "cancelled" });
    second.child.child.stdin.end();
    assert.deepEqual(await second.child.exit, [0, null]);
  } finally {
    await Promise.all(children.map(child => child.dispose()));
    await rm(root, { recursive: true, force: true });
  }
});
