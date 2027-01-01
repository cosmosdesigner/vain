import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openMcpClient } from "../build/host/mcp-client.js";
import { McpHost } from "../build/host/mcp.js";
import { openDailyApplication } from "../build/host/daily-application.js";
import { Conversation } from "../build/terminal/conversation.js";

// Deterministic in-process MCP server: newline-delimited JSON-RPC 2.0 on stdio,
// no network. `halt` never answers, forcing the per-call deadline.
const serverScript = String.raw`
import readline from "node:readline";
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    reply(message.id, { protocolVersion: "2024-11-05", capabilities: { tools: {} },
      serverInfo: { name: "fake", version: "0.0.0" } });
  } else if (message.method === "notifications/initialized") {
    // Handshake notification: no response is expected.
  } else if (message.method === "tools/list") {
    reply(message.id, { tools: [{ name: "echo", description: "Echo",
      inputSchema: { type: "object", properties: {}, additionalProperties: false } }] });
  } else if (message.method === "tools/call") {
    const name = message.params.name;
    if (name === "echo") {
      reply(message.id, { content: [{ type: "text", text: "echo:" + String(message.params.arguments?.value ?? "") }] });
    } else if (name === "nontext") {
      reply(message.id, { content: [{ type: "image", data: "aGk=", mimeType: "image/png" }] });
    } else if (name === "halt") {
      // Never responds: forces the per-call timeout.
    }
  }
});
`;

const entry = (name, description = "Fixture tool.") => ({
  name, description,
  inputSchema: { type: "object", properties: { value: { type: "string" } }, required: [], additionalProperties: false },
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "vain-mcp-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, "fake-server.mjs");
  await writeFile(script, serverScript);
  return { root, script };
}

test("openMcpClient handshakes over stdio and resolves requests by id", async (t) => {
  const { root, script } = await fixture(t);
  const client = await openMcpClient({ command: process.execPath, args: [script], cwd: root, timeoutMs: 2000 });
  t.after(() => client.close());
  const listed = await client.listTools({});
  assert.equal(listed.tools.length, 1);
  assert.equal(listed.tools[0].name, "echo");
  assert.deepEqual(await client.callTool({ name: "echo", arguments: { value: "hi" } }),
    { content: [{ type: "text", text: "echo:hi" }] });
  assert.deepEqual(await client.callTool({ name: "echo", arguments: { value: "again" } }, {}),
    { content: [{ type: "text", text: "echo:again" }] });
});

test("an oversized stdout frame fails the transport before parsing, without retry", async (t) => {
  const { root, script } = await fixture(t);
  const client = await openMcpClient({ command: process.execPath, args: [script], cwd: root, timeoutMs: 2000,
    maxMessageBytes: 256 });
  t.after(() => client.close());
  await assert.rejects(client.callTool({ name: "echo", arguments: { value: "x".repeat(512) } }), { code: "mcp_transport" });
  await assert.rejects(client.callTool({ name: "echo", arguments: { value: "late" } }), { code: "mcp_transport" });
});

test("McpHost exposes code-mode tools with external effect and mcp: approval identity", async (t) => {
  const { root, script } = await fixture(t);
  const host = new McpHost([{ id: "records", command: process.execPath, args: [script],
    allowlist: [entry("echo", "Echo a value.")] }], root);
  t.after(() => host.close());
  const tools = host.tools("code");
  assert.equal(tools.length, 1);
  assert.equal(tools[0].definition.name, "mcp_records_echo");
  assert.equal(tools[0].definition.capabilityType, "run");
  assert.deepEqual(host.tools("ask"), []);
  assert.deepEqual(host.tools("plan"), []);
  const prepared = tools[0].prepare({ value: "hi" }, "call-1");
  assert.equal(prepared.effect, "external");
  assert.equal(prepared.request.capabilityType, "run");
  assert.equal(prepared.request.commandName, "mcp:records:echo");
  assert.equal(prepared.request.reason, "external mcp tool");
  assert.deepEqual(prepared.target, { server: "records", tool: "echo" });
  assert.deepEqual(await prepared.execute(new AbortController().signal), { ok: true, trust: "untrusted", text: ["echo:hi"] });
  const invalid = await tools[0].prepare({ value: 5 }).execute();
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, "invalid_arguments");
});

test("non-text results and timeouts return mcp_unconfirmed_result without retry", async (t) => {
  const { root, script } = await fixture(t);
  const host = new McpHost([{ id: "records", command: process.execPath, args: [script],
    allowlist: [entry("nontext"), entry("halt")] }], root);
  t.after(() => host.close());
  const [nontext, halt] = host.tools("code");
  assert.deepEqual(await nontext.prepare({}).execute(), { ok: false, code: "mcp_unconfirmed_result" });
  assert.deepEqual(await halt.prepare({}).execute(), { ok: false, code: "mcp_unconfirmed_result" });
  assert.deepEqual(await nontext.prepare({}).execute(), { ok: false, code: "mcp_unconfirmed_result" });
});

test("invalid MCP server or allowlist configuration is rejected", () => {
  const valid = entry("echo");
  for (const servers of [
    [{ id: "bad id", command: process.execPath, allowlist: [valid] }],
    [{ id: "records", command: "", allowlist: [valid] }],
    [{ id: "records", command: process.execPath, allowlist: [] }],
    [{ id: "records", command: process.execPath, allowlist: [{ ...valid, name: "bad name" }] }],
    [{ id: "records", command: process.execPath, allowlist: [{ ...valid, description: "" }] }],
    [{ id: "records", command: process.execPath, allowlist: [{ ...valid, inputSchema: { type: "object" } }] }],
    [{ id: "records", command: process.execPath,
      allowlist: [{ ...valid, inputSchema: { type: "array", additionalProperties: false } }] }],
    [{ id: "records", command: process.execPath, allowlist: [valid] },
      { id: "records", command: process.execPath, allowlist: [valid] }],
    Array.from({ length: 9 }, (_, index) => ({ id: `s${index}`, command: process.execPath, allowlist: [valid] })),
  ]) assert.throws(() => new McpHost(servers, "/workspace"), TypeError);
});

test("sanitized tool names must stay unique across servers", () => {
  const valid = entry("echo");
  assert.throws(() => new McpHost([
    { id: "records.one", command: process.execPath, allowlist: [valid] },
    { id: "records_one", command: process.execPath, allowlist: [valid] },
  ], "/workspace"), /duplicate tool name mcp_records_one_echo/);
});

test("close terminates the server process and cancels pending requests", async (t) => {
  const { root, script } = await fixture(t);
  const client = await openMcpClient({ command: process.execPath, args: [script], cwd: root, timeoutMs: 5000 });
  // Attach the rejection handler before closing: close() cancels the pending call.
  const pending = assert.rejects(client.callTool({ name: "halt", arguments: {} }), { code: "mcp_transport" });
  await client.close();
  await pending;
  await client.close(); // Closing twice is safe.
});

test("mcp servers round-trip through config.json and the daily client", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "vain-daily-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const workspace = join(tmp, "workspace"), state = join(tmp, "state");
  await mkdir(workspace);
  await mkdir(state, { mode: 0o700 });
  const script = join(state, "fake-server.mjs");
  await writeFile(script, serverScript);
  await writeFile(join(state, "config.json"), JSON.stringify({ models: [], mcp: { servers: [
    { id: "records", command: process.execPath, args: [script], allowlist: [entry("echo", "Echo a value.")] },
  ] } }));
  const daily = await openDailyApplication(workspace, state, "personal");
  t.after(() => daily.client.close());
  assert.equal(typeof daily.client.mcp, "function");
  assert.deepEqual(daily.client.mcp().tools("code").map(({ definition }) => definition.name), ["mcp_records_echo"]);
  assert.deepEqual(daily.client.mcp().tools("ask"), []);
  // A config without mcp also opens cleanly and exposes no tools.
  const bare = join(tmp, "bare-state");
  await mkdir(bare, { mode: 0o700 });
  const plain = await openDailyApplication(join(tmp, "bare-workspace"), bare, "work");
  t.after(() => plain.client.close());
  assert.deepEqual(plain.client.mcp().tools("code"), []);
});

test("MCP approval requests always prompt, even in tier 0, and summarize the logical destination", async () => {
  const conversation = new Conversation("/workspace", "/state", "personal");
  conversation.permissions("0");
  conversation.sheet.choices[1].choose();
  assert.equal(conversation.permissionTier, 0);
  const signal = new AbortController().signal;
  const request = { sessionId: "s", turnId: "t", capabilityType: "run", commandName: "mcp:records:echo",
    target: { server: "records", tool: "echo" } };
  const allowed = conversation.hooks.approve(request, signal);
  assert.ok(conversation.decision, "MCP calls must prompt for approval in tier 0");
  assert.match(conversation.decision.summary, /Chamar a ferramenta MCP "echo" no servidor "records"/);
  conversation.decision.yes();
  assert.equal(await allowed, "allow");
  const denied = conversation.hooks.approve(request, signal);
  assert.ok(conversation.decision, "MCP calls must prompt again for every call");
  conversation.decision.no();
  assert.equal(await denied, "deny");
  assert.equal(conversation.decision, undefined);
});
