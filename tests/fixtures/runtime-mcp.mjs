// Standalone consumer example; all I/O belongs to the injected host client.
import { Buffer } from "node:buffer";

const engineName = /^[A-Za-z0-9_-]{1,64}$/;
const hostId = /^[A-Za-z0-9._-]{1,128}$/;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const onlyKeys = (value, allowed) => Object.keys(value).every(key => allowed.includes(key));
const unknown = code => ({ ok: false, code, outcome: "unknown" });

async function bounded(parent, timeoutMs, invoke) {
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort();
  if (parent?.aborted) throw new Error("MCP request interrupted");
  const { promise: interrupted, reject } = Promise.withResolvers();
  const onAbort = () => reject(new Error("MCP request interrupted"));
  signal.addEventListener("abort", onAbort, { once: true });
  parent?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, timeoutMs);
  try {
    const result = await Promise.race([interrupted, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return invoke(signal);
    })]);
    signal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    parent?.removeEventListener("abort", cancel);
  }
}

async function confirmTools(listTools, allowlist, signal, timeoutMs) {
  // One deadline for the entire listing, including all pages.
  await bounded(signal, timeoutMs, async requestSignal => {
    const seenNames = new Set();
    const seenCursors = new Set();
    let cursor;
    for (let page = 0; page < 3; page++) {
      requestSignal.throwIfAborted();
      const response = await listTools(cursor === undefined ? {} : { cursor }, { signal: requestSignal });
      requestSignal.throwIfAborted();
      if (!record(response) || !Array.isArray(response.tools) || response.tools.length > 32) throw new Error();
      for (const entry of response.tools) {
        if (!record(entry) || typeof entry.name !== "string" || !entry.name.length ||
            entry.name.length > 128 || seenNames.has(entry.name)) throw new Error();
        seenNames.add(entry.name);
      }
      cursor = response.nextCursor;
      if (cursor === undefined) {
        if (allowlist.every(({ name }) => seenNames.has(name))) return;
        throw new Error();
      }
      if (typeof cursor !== "string" || !cursor.length || cursor.length > 256 || seenCursors.has(cursor)) throw new Error();
      seenCursors.add(cursor);
    }
    throw new Error();
  });
}

function textResult(response) {
  if (!record(response) || !onlyKeys(response, ["content", "isError", "_meta"]) ||
      (Object.hasOwn(response, "isError") && response.isError !== false) ||
      !Array.isArray(response.content) || response.content.length < 1 || response.content.length > 8) {
    return unknown("mcp_unconfirmed_result");
  }
  const text = [];
  let bytes = 0;
  for (const block of response.content) {
    if (!record(block) || !onlyKeys(block, ["type", "text", "annotations", "_meta"]) ||
        block.type !== "text" || typeof block.text !== "string" || block.text.length > 4096 ||
        // Exclude terminal controls (except tab and LF) and bidi formatting controls.
        /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(block.text)) {
      return unknown("mcp_unconfirmed_result");
    }
    bytes += Buffer.byteLength(block.text, "utf8");
    if (bytes > 4096) return unknown("mcp_unconfirmed_result");
    text.push(block.text);
  }
  return { ok: true, trust: "untrusted", text };
}

/**
 * Adapt an already-connected host client. See runtime-mcp.md for the interface
 * and the required engine approval and recovery policy.
 */
export async function createMcpTools({
  client, serverId, serverRevision, allowlist = [], discovery = false, timeoutMs = 1000, signal,
} = {}) {
  if (typeof serverId !== "string" || !hostId.test(serverId) ||
      typeof serverRevision !== "string" || !hostId.test(serverRevision) ||
      !Array.isArray(allowlist) || allowlist.length > 8 ||
      typeof discovery !== "boolean" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new TypeError("Invalid MCP adapter configuration");
  }
  const names = new Set();
  const allowed = Array.from(allowlist, entry => {
    if (!record(entry) || typeof entry.name !== "string" || !engineName.test(entry.name) || names.has(entry.name) ||
        typeof entry.description !== "string" || !entry.description.trim() || entry.description.length > 256 ||
        !record(entry.inputSchema) || entry.inputSchema.type !== "object" || entry.inputSchema.additionalProperties !== false) {
      throw new TypeError("Invalid MCP allowlist entry");
    }
    names.add(entry.name);
    return { name: entry.name, description: entry.description, inputSchema: structuredClone(entry.inputSchema) };
  });
  if (!allowed.length) return [];
  if (typeof client?.callTool !== "function" || (discovery && typeof client?.listTools !== "function")) {
    throw new TypeError("MCP client is missing required methods");
  }
  const callTool = client.callTool.bind(client);
  if (discovery) {
    try { await confirmTools(client.listTools.bind(client), allowed, signal, timeoutMs); }
    catch { throw new Error("MCP discovery did not confirm the allowlist"); }
  }

  const revision = JSON.stringify(["mcp-example/v1", serverId, serverRevision]);
  return allowed.map(({ name, description, inputSchema }) => ({
    name, description, inputSchema, revision,
    effect: "external",
    permissions: [`mcp:${serverId}:${name}`],
    async execute(input, { signal: toolSignal }) {
      try {
        const response = await bounded(toolSignal, timeoutMs,
          requestSignal => callTool({ name, arguments: input }, { signal: requestSignal }));
        return textResult(response);
      } catch {
        // Don't expose exceptions or retry: no response does not imply no effect.
        return unknown("mcp_request_unconfirmed");
      }
    },
  }));
}
