// MCP stdio transport (Phase 2): newline-delimited JSON-RPC 2.0 over a child
// process. Scope follows runtime-mcp.md: local servers with literal argv, no
// shell, no HTTP/SSE/TLS/auth (Phase 3). Any transport failure rejects with
// McpTransportError ({ ok: false, code: "mcp_transport" }) and is never
// retried by this client: no response does not imply no effect.
import { spawn } from "node:child_process";
import { Buffer } from "node:buffer";

/** A failed or unusable MCP stdio transport. Callers must not retry. */
export class McpTransportError extends Error {
  readonly code = "mcp_transport";
  constructor(message: string) {
    super(message);
    this.name = "McpTransportError";
  }
}

export type McpClientOptions = {
  /** Server executable. Spawned with literal argv; no shell is involved. */
  command: string;
  args?: readonly string[];
  /** Working directory for the server process; defaults to the inherited cwd. */
  cwd?: string;
  /** Lifetime signal: aborting closes the client and cancels pending requests. */
  signal?: AbortSignal;
  /** Maximum size of one newline-delimited JSON message, checked before parsing. */
  maxMessageBytes?: number;
  /** Per-request deadline in milliseconds, clamped to 1..30000 (default 1000). */
  timeoutMs?: number;
};

type PendingRequest = {
  resolve(value: unknown): void;
  reject(error: unknown): void;
  timer: ReturnType<typeof setTimeout>;
  onAbort(): void;
  signal?: AbortSignal;
};

export type McpClient = {
  /** `tools/call`. Resolves with the decoded result, not the JSON-RPC envelope. */
  callTool(params: { name: string; arguments?: Record<string, unknown> }, options?: { signal?: AbortSignal }):
    Promise<Record<string, unknown>>;
  /** `tools/list`. Resolves with the decoded result, not the JSON-RPC envelope. */
  listTools(params: { cursor?: string }, options?: { signal?: AbortSignal }):
    Promise<Record<string, unknown>>;
  /** Terminates the server process (SIGTERM, then SIGKILL after a short grace). */
  close(): Promise<void>;
};

/**
 * Spawn an MCP server over stdio and complete the `initialize` handshake.
 * Messages are single-line JSON on stdin/stdout; server notifications are
 * ignored and requests are resolved by their incremental numeric id.
 */
export async function openMcpClient(options: McpClientOptions): Promise<McpClient> {
  if (typeof options?.command !== "string" || !options.command || options.command.length > 128) {
    throw new TypeError("Invalid MCP server command");
  }
  const args = options.args ?? [];
  if (!Array.isArray(args) || args.length > 32 || args.some((arg) => typeof arg !== "string" || arg.length > 1024)) {
    throw new TypeError("Invalid MCP server arguments");
  }
  if (options.maxMessageBytes !== undefined &&
      (!Number.isSafeInteger(options.maxMessageBytes) || options.maxMessageBytes < 1)) {
    throw new TypeError("Invalid MCP message size limit");
  }
  const maxMessageBytes = options.maxMessageBytes ?? 4 * 1024 * 1024;
  const timeoutMs = Math.min(30_000, Math.max(1, options.timeoutMs ?? 1000));
  options.signal?.throwIfAborted();
  const child = spawn(options.command, [...args], { cwd: options.cwd, stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map<number, PendingRequest>();
  let failure: McpTransportError | undefined;
  let nextId = 0;
  let exited = false;
  let closing: Promise<void> | undefined;

  const settle = (id: number, finish: (entry: PendingRequest) => void) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener("abort", entry.onAbort);
    finish(entry);
  };
  const failTransport = (error: McpTransportError) => {
    if (failure) return;
    failure = error;
    for (const id of [...pending.keys()]) settle(id, (entry) => entry.reject(error));
  };
  const handleMessage = (line: string) => {
    const frame = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!frame) return;
    // Payload defence before parsing: an oversized frame fails the transport.
    if (Buffer.byteLength(frame, "utf8") > maxMessageBytes) {
      return failTransport(new McpTransportError("MCP message exceeds the transport size limit"));
    }
    let message: unknown;
    try { message = JSON.parse(frame); }
    catch { return failTransport(new McpTransportError("MCP transport received a malformed JSON line")); }
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      return failTransport(new McpTransportError("MCP transport received an invalid message"));
    }
    const { id, result, error } = message as { id?: unknown; result?: unknown; error?: unknown };
    if (id === undefined || id === null) return; // Server notifications are ignored.
    if (typeof id !== "number" || !pending.has(id)) return; // Not one of our requests (or already settled).
    settle(id, (entry) => {
      if (error !== undefined) {
        entry.reject(new McpTransportError(`MCP server error: ${JSON.stringify(error)}`));
      } else {
        entry.resolve(result);
      }
    });
  };
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      handleMessage(line);
      if (failure) { buffer = ""; return; }
      newline = buffer.indexOf("\n");
    }
    if (Buffer.byteLength(buffer, "utf8") > maxMessageBytes) {
      failTransport(new McpTransportError("MCP message exceeds the transport size limit"));
    }
  });
  child.stdin.on("error", () => failTransport(new McpTransportError("MCP stdio write failed")));
  child.on("error", () => failTransport(new McpTransportError("Could not start the MCP server process")));
  child.on("exit", () => {
    exited = true;
    // A pending request can never be answered after the process is gone.
    failTransport(new McpTransportError("MCP server process exited"));
  });
  const write = (message: unknown) => {
    try { return child.stdin.write(`${JSON.stringify(message)}\n`); }
    catch { failTransport(new McpTransportError("MCP stdio write failed")); return false; }
  };
  const request = <T>(method: string, params: unknown, call: { signal?: AbortSignal } = {}): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (failure) return reject(failure);
      const id = ++nextId;
      const entry: PendingRequest = {
        resolve: (value) => resolve(value as T),
        reject,
        timer: setTimeout(() => settle(id, (pendingEntry) => pendingEntry.reject(
          new McpTransportError(`MCP request timed out after ${timeoutMs}ms: ${method}`))), timeoutMs),
        onAbort: () => settle(id, (pendingEntry) => pendingEntry.reject(
          call.signal?.reason instanceof Error ? call.signal.reason : new McpTransportError("MCP request aborted"))),
        signal: call.signal,
      };
      pending.set(id, entry);
      call.signal?.addEventListener("abort", entry.onAbort, { once: true });
      if (call.signal?.aborted) { entry.onAbort(); return; }
      if (!write({ jsonrpc: "2.0", id, method, params })) {
        settle(id, (pendingEntry) => pendingEntry.reject(new McpTransportError("MCP stdio write failed")));
      }
    });
  const notify = (method: string) => write({ jsonrpc: "2.0", method });
  const close = (): Promise<void> => closing ??= new Promise<void>((resolve) => {
    failTransport(new McpTransportError("MCP stdio client closed"));
    if (exited) return resolve();
    const killTimer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already exiting */ }
    }, 750);
    child.once("exit", () => { clearTimeout(killTimer); resolve(); });
    try { child.kill("SIGTERM"); }
    catch { clearTimeout(killTimer); resolve(); }
  });
  options.signal?.addEventListener("abort", () => { void close(); }, { once: true });
  try {
    await request<unknown>("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "vain", version: "0.3.0" },
    }, { signal: options.signal });
    if (!notify("notifications/initialized")) {
      throw new McpTransportError("MCP stdio write failed during the handshake");
    }
  } catch (error) {
    void close();
    throw error;
  }
  return {
    callTool: (params, call = {}) => request<Record<string, unknown>>("tools/call", params, call),
    listTools: (params, call = {}) => request<Record<string, unknown>>("tools/list", params, call),
    close,
  };
}
