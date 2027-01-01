// MCP host tools for the daily TUI (Phase 2: local stdio servers only).
// Mirrors the security contract of runtime-mcp.md and tests/fixtures/runtime-mcp.mjs:
// a closed allowlist per server with host-reviewed schemas, an external effect on
// every call, explicit operator approval (mcp:<server>:<tool>), bounded delimited
// text results and no replay after an unconfirmed outcome. Only host-reviewed
// config (server id, tool names, descriptions, schemas) enters the model catalog;
// nothing from the server process does.
import { Buffer } from "node:buffer";
import * as AjvNamespace from "ajv";
import type { CodingTool, ToolResult } from "../core/coding-turn.js";
import type { DailyMode } from "../sdk/index.js";
import { openMcpClient, type McpClient } from "./mcp-client.js";

const ajv = new AjvNamespace.default({ ownProperties: true });
const serverIdPattern = /^[A-Za-z0-9._-]{1,128}$/;
const toolNamePattern = /^[A-Za-z0-9_-]{1,64}$/;
// Per-call deadline follows runtime-mcp.md: clamped to 1..30000ms, 1000ms by default.
const callTimeoutMs = 1000;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const onlyKeys = (value: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(value).every((key) => allowed.includes(key));
const sanitize = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, "_");
const unconfirmed = (): ToolResult => ({ ok: false, code: "mcp_unconfirmed_result" });

export type McpToolEntry = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};
export type McpServerConfig = {
  id: string;
  command: string;
  args?: string[];
  allowlist: McpToolEntry[];
};

/** Bounded, delimited text result validation (runtime-mcp.md). */
function textResult(response: unknown): ToolResult {
  if (!isRecord(response) || !onlyKeys(response, ["content", "isError", "_meta"]) ||
      (Object.hasOwn(response, "isError") && response.isError !== false) ||
      !Array.isArray(response.content) || response.content.length < 1 || response.content.length > 8) {
    return unconfirmed();
  }
  const text: string[] = [];
  let bytes = 0;
  for (const block of response.content) {
    if (!isRecord(block) || !onlyKeys(block, ["type", "text", "annotations", "_meta"]) ||
        block.type !== "text" || typeof block.text !== "string" || block.text.length > 4096 ||
        // Exclude terminal controls (except tab and LF) and bidi formatting controls.
        /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(block.text)) {
      return unconfirmed();
    }
    bytes += Buffer.byteLength(block.text, "utf8");
    if (bytes > 4096) return unconfirmed();
    text.push(block.text);
  }
  return { ok: true, trust: "untrusted", text };
}

/** Created by the trusted host from reviewed config; repositories, guests and models cannot reach this API. */
export class McpHost {
  private readonly servers: readonly McpServerConfig[];
  private readonly clients = new Map<string, Promise<McpClient>>();

  constructor(servers: readonly McpServerConfig[], private readonly workspace: string, private readonly signal?: AbortSignal) {
    if (!Array.isArray(servers) || servers.length > 8) throw new TypeError("Invalid MCP server list");
    const ids = new Set<string>();
    const names = new Set<string>();
    for (const server of servers) {
      const entry: unknown = server;
      if (!isRecord(entry) || typeof entry.id !== "string" || !serverIdPattern.test(entry.id) || ids.has(entry.id) ||
          typeof entry.command !== "string" || !entry.command || entry.command.length > 128 ||
          (entry.args !== undefined && (!Array.isArray(entry.args) || entry.args.length > 32 ||
            entry.args.some((arg) => typeof arg !== "string" || arg.length > 1024)))) {
        throw new TypeError("Invalid MCP server configuration");
      }
      if (!Array.isArray(entry.allowlist) || entry.allowlist.length < 1 || entry.allowlist.length > 8) {
        throw new TypeError("Invalid MCP allowlist");
      }
      for (const item of entry.allowlist) {
        if (!isRecord(item) || typeof item.name !== "string" || !toolNamePattern.test(item.name) ||
            typeof item.description !== "string" || !item.description.trim() || item.description.length > 256 ||
            !isRecord(item.inputSchema) || item.inputSchema.type !== "object" ||
            item.inputSchema.additionalProperties !== false) {
          throw new TypeError("Invalid MCP allowlist entry");
        }
        const name = `mcp_${sanitize(entry.id as string)}_${sanitize(item.name)}`;
        // Sanitized names must stay unique: the engine catalog identifies tools by name.
        if (names.has(name)) throw new TypeError(`Invalid MCP allowlist entry: duplicate tool name ${name}`);
        names.add(name);
      }
      ids.add(entry.id as string);
    }
    this.servers = structuredClone(servers);
  }

  tools(mode: DailyMode = "code"): CodingTool[] {
    if (mode !== "code") return [];
    return this.servers.flatMap((server) => server.allowlist.map((entry) => ({
      definition: {
        name: `mcp_${sanitize(server.id)}_${sanitize(entry.name)}`,
        description: entry.description,
        inputSchema: entry.inputSchema,
        capabilityType: "run" as const,
      },
      prepare: (input: Record<string, unknown>) => ({
        // PolicyDecisionRequest.capabilityType has no "external" member (only
        // read|write|search|run|unknown); "run" plus the reserved "mcp:<server>:<tool>"
        // commandName prefix is the deliberate vehicle that makes the approval prompt
        // identify the logical MCP destination. The prefix is recognized in
        // src/terminal/conversation.ts, which always asks and never auto-allows.
        request: {
          capabilityType: "run" as const,
          commandName: `mcp:${server.id}:${entry.name}`,
          reason: "external mcp tool",
        },
        target: { server: server.id, tool: entry.name },
        effect: "external" as const,
        execute: (signal?: AbortSignal) => this.call(server, entry, input, signal),
      }),
    })));
  }

  /** Close every open stdio client; safe to call more than once. */
  async close() {
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled(clients.map((client) => client.then((opened) => opened.close(), () => undefined)));
  }

  dispose() { return this.close(); }

  private async call(server: McpServerConfig, entry: McpToolEntry, input: unknown, signal?: AbortSignal): Promise<ToolResult> {
    // The engine validates arguments before approval; this is a second, independent check.
    const validate = ajv.compile(entry.inputSchema);
    ajv.removeSchema(entry.inputSchema);
    if (!isRecord(input) || !validate(input)) {
      return { ok: false, code: "invalid_arguments", message: "Invalid MCP tool arguments." };
    }
    try {
      const client = await this.client(server);
      return textResult(await client.callTool({ name: entry.name, arguments: input }, { signal }));
    } catch {
      // Timeout, cancellation, transport or server failure: no response does not imply
      // no effect. Never expose raw errors and never replay tools/call (runtime-mcp.md).
      return unconfirmed();
    }
  }

  private client(server: McpServerConfig): Promise<McpClient> {
    const existing = this.clients.get(server.id);
    if (existing) return existing;
    // Lazy stdio spawn, once per server. A failed connection setup is not cached:
    // connecting is not an effect, so a later, separately approved call may reconnect.
    const opened = openMcpClient({
      command: server.command, args: server.args, cwd: this.workspace, signal: this.signal, timeoutMs: callTimeoutMs,
    }).catch((error: unknown) => {
      this.clients.delete(server.id);
      throw error;
    });
    this.clients.set(server.id, opened);
    return opened;
  }
}
