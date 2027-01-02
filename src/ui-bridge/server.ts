import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { version } from "../core/manual.js";
import { Conversation, type Choice, type Sheet } from "../terminal/conversation.js";
import { maxDraft } from "../terminal/editor.js";
import { runAction } from "./actions.js";
import { permissionContent, present, sheetChoices, sheetPageCount, type VisibleSheet } from "./presentation.js";

type JsonObject = Record<string, unknown>;
type Id = string | number | null;
type StopReason = "end_turn" | "cancelled" | "refusal" | "max_tokens" | "max_turn_requests";
const object = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
const isId = (value: unknown): value is Id => value === null ||
  typeof value === "string" && value.length <= 256 || typeof value === "number" && Number.isFinite(value);
class RpcError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}
const invalid = (message: string) => new RpcError(-32602, message);
const unavailable = (message: string) => new RpcError(-32000, message);

function serve(c: Conversation) {
  const { stdin, stdout } = process;
  const maxInput = 256 * 1024;
  let initialized = false, opening = false, closed = false, blocked = false;
  let sessionId: string | undefined;
  let action: Promise<void> | undefined;
  let prompt: { cancelled: boolean; check: () => void } | undefined;
  let permission: { id: string; decision: NonNullable<Conversation["decision"]>; timer: NodeJS.Timeout } | undefined;
  const pages = new WeakMap<Sheet, number>();
  let sheet: (VisibleSheet & { sourceChoices?: Choice[] }) | undefined;
  let lastState = "";
  let pin = c.pin, pinLabel = c.pinLabel, routeCurrent = false;
  let timer: NodeJS.Timeout | undefined;
  let queuedUpdate = false;
  let chunks: Buffer[] = [], length = 0;

  function write(message: string) {
    if (closed) return;
    // A client that doesn't read replies cannot hold an unbounded write queue.
    if (stdout.writableLength + Buffer.byteLength(message) > 1024 * 1024) return shutdown();
    blocked = !stdout.write(`${message}\n`);
  }
  const send = (payload: JsonObject) => write(JSON.stringify({ jsonrpc: "2.0", ...payload }));
  const error = (id: Id, code: number, message: string) => send({ id, error: { code, message } });

  function publish() {
    clearTimeout(timer);
    timer = undefined;
    if (!sessionId || closed || blocked) return;
    const source = c.decision ? undefined : c.sheet;
    if (!source) sheet = undefined;
    else {
      const sourceChoices = "choices" in source ? source.choices : undefined;
      const pageCount = sheetPageCount(source);
      const page = Math.min(pages.get(source) ?? 0, pageCount - 1);
      if (sheet?.source !== source || sheet.sourceChoices !== sourceChoices || sheet.page !== page) {
        pages.set(source, page);
        const options = sheetChoices(source, page, next => {
          if (c.sheet === source && !c.decision) {
            pages.set(source, next);
            changed();
          }
        });
        sheet = { id: randomUUID(), source, sourceChoices, page, pageCount, options };
      }
    }
    const next = JSON.stringify({ jsonrpc: "2.0", method: "_vain/state", params: present(c, sheet, routeCurrent) });
    if (next !== lastState) {
      lastState = next;
      write(next);
    }
  }

  function clearPermission() {
    const pending = permission;
    clearTimeout(pending?.timer);
    permission = undefined;
    return pending;
  }

  function syncPermission() {
    if (!sessionId || closed || permission?.decision === c.decision) return;
    clearPermission();
    const decision = c.decision;
    if (!decision) return;
    const content = permissionContent(decision);
    if (!content) {
      decision.no();
      return;
    }
    const id = randomUUID();
    permission = { id, decision, timer: setTimeout(() => {
      if (permission?.id === id && clearPermission() && c.decision === decision) decision.no();
    }, 120_000) };
    send({ id, method: "session/request_permission", params: {
      sessionId,
      toolCall: { toolCallId: id, title: content.title, content: [{ type: "content", content: { type: "text", text: content.text } }] },
      options: [
        { optionId: "deny", name: "Deny", kind: "reject_once" },
        { optionId: "allow", name: decision.trustRoute ? "Allow and trust this route for this conversation" : "Allow",
          kind: decision.trustRoute ? "allow_always" : "allow_once" },
      ],
    } });
  }

  function acceptPermission(message: JsonObject) {
    if (!permission || message.id !== permission.id) return;
    const { decision } = clearPermission()!;
    if (closed || c.decision !== decision) return;
    const outcome = object(object(message.result)?.outcome);
    if (message.jsonrpc === "2.0" && !("error" in message) && !("method" in message) &&
      outcome?.outcome === "selected" && outcome.optionId === "allow") decision.yes();
    else decision.no();
  }

  function changed() {
    if (closed) return;
    if (c.pin !== pin || c.pinLabel !== pinLabel || !c.model || !c.provider) routeCurrent = false;
    if (c.activeMode && c.model && c.provider) routeCurrent = true;
    pin = c.pin;
    pinLabel = c.pinLabel;
    if (!queuedUpdate) {
      queuedUpdate = true;
      queueMicrotask(() => {
        queuedUpdate = false;
        if (closed) return;
        syncPermission();
        prompt?.check();
      });
    }
    if (sessionId && !timer && !blocked) timer = setTimeout(publish, 40);
  }
  const unsubscribe = c.subscribe(changed);

  function cancel() {
    if (prompt) prompt.cancelled = true;
    if (!c.interrupt() && prompt && c.queued.length) c.drop();
    changed();
  }

  function shutdown() {
    if (closed) return;
    closed = true;
    unsubscribe();
    clearTimeout(timer);
    stdin.destroy();
    // Abort first so an outstanding consent can never resume the operation.
    cancel();
    clearPermission();
    c.decision?.no();
    c.dismiss();
    prompt?.check();
    void (async () => {
      try {
        await action?.catch(() => {});
        await c.shutdown();
      } catch {
        process.exitCode = 1;
        process.stderr.write("Vain bridge cleanup failed.\n");
      }
    })();
  }

  function requireSession(params?: JsonObject) {
    if (!sessionId || params?.sessionId !== sessionId) throw invalid("Unknown sessionId.");
    return params;
  }

  function startPrompt(params: JsonObject) {
    if (prompt || action || c.submissionPending || c.queued.length || c.decision) throw unavailable("Finish the current operation or clear its queue first.");
    if (!Array.isArray(params.prompt) || !params.prompt.length || params.prompt.length > 64 ||
      params.prompt.some(block => object(block)?.type !== "text" || typeof block.text !== "string")) {
      throw invalid("Only text prompt blocks are supported.");
    }
    const text = params.prompt.map(block => block.text as string).join("\n");
    if (!text.trim() || text.length > maxDraft) throw invalid(`Supply text up to ${maxDraft} characters.`);
    const previous = c.transcript.rows.findLast(row => row.completion)?.completion;
    if (!c.send(text)) throw unavailable("The prompt was not accepted.");
    // A previous interrupt may have left an empty paused queue.
    if (c.paused) c.go();
    return new Promise<{ stopReason: StopReason }>(resolve => {
      const current = prompt = { cancelled: false, check: () => {
        if (!closed && c.submissionPending) return;
        prompt = undefined;
        const completion = c.transcript.rows.findLast(row => row.completion)?.completion;
        const result = completion && completion !== previous ? completion : undefined;
        const stopReason: StopReason = current.cancelled || result?.status === "cancelled" ? "cancelled" :
          result?.reason === "model_output_budget" || result?.reason === "truncated" ? "max_tokens" :
          result?.reason === "model_round_budget" || result?.reason === "tool_call_budget" ? "max_turn_requests" :
          result && result.status !== "completed" || c.queued.length ? "refusal" : "end_turn";
        resolve({ stopReason });
      } };
    });
  }

  async function applyAction(params: JsonObject) {
    const hasCommand = "command" in params;
    if (hasCommand) {
      if (typeof params.command !== "string" || params.command.length > 4096 ||
        ["sheetId", "index", "value", "dismiss"].some(key => key in params)) throw invalid("Invalid command action.");
    } else {
      if (typeof params.sheetId !== "string" || Number("index" in params) + Number("value" in params) + Number("dismiss" in params) !== 1 ||
        "index" in params && (typeof params.index !== "number" || !Number.isSafeInteger(params.index) || params.index < 0) ||
        "value" in params && (typeof params.value !== "string" || params.value.length > 4096) ||
        "dismiss" in params && params.dismiss !== true) throw invalid("Invalid sheet action.");
    }
    const source = c.sheet;
    const current = source && sheet?.source === source && sheet.id === params.sheetId && sheet.page === pages.get(source) &&
      (!("choices" in source) || sheet.sourceChoices === source.choices) ? sheet : undefined;
    if (!hasCommand && (!current || c.decision)) throw invalid("Sheet is not current.");
    if (action) {
      // Dismissing a published loading sheet aborts Conversation's model discovery.
      if (current && params.dismiss === true) { c.dismiss(); return {}; }
      throw unavailable("Wait for the current action.");
    }
    action = Promise.resolve().then(async () => {
      if (closed) return;
      if (hasCommand) return runAction(c, params.command as string);
      if (!current || current.source !== c.sheet || c.decision) throw invalid("Sheet is not current.");
      if (params.dismiss === true) return c.dismiss();
      if (c.submissionPending) throw unavailable("Wait for the current operation.");
      if (typeof params.value === "string" && "prompt" in current.source) return current.source.prompt(params.value);
      const choice = typeof params.index === "number" ? current.options[params.index] : undefined;
      if (!choice) throw invalid("Invalid sheet selection.");
      return choice.choose();
    });
    try { await action; }
    catch (failure) {
      if (failure instanceof RpcError) throw failure;
      c.report(failure);
      throw unavailable("The action could not be completed. See Vain feedback.");
    } finally { action = undefined; }
    return {};
  }

  async function request(method: string, params?: JsonObject) {
    if (method === "initialize") {
      if (!Number.isSafeInteger(params?.protocolVersion) || Number(params?.protocolVersion) < 1) throw invalid("Invalid ACP protocolVersion.");
      initialized = true;
      return { protocolVersion: 1, agentInfo: { name: "vain", title: "Vain", version }, agentCapabilities: { loadSession: false } };
    }
    if (!initialized) throw unavailable("Initialize the bridge first.");
    switch (method) {
      case "session/new":
        if (sessionId || opening) throw unavailable("This bridge supports one ACP session.");
        if (params?.cwd !== undefined && params.cwd !== c.workspace) throw invalid("cwd must match the launch workspace.");
        if (params?.mcpServers !== undefined && (!Array.isArray(params.mcpServers) || params.mcpServers.length)) {
          throw invalid("MCP servers must be configured by Vain, not by the ACP client.");
        }
        opening = true;
        try {
          await c.open();
          if (!c.client) throw unavailable("Could not open the Vain configuration.");
          if (closed) return {};
          sessionId = randomUUID();
          return { sessionId };
        } finally { opening = false; }
      case "session/prompt": return startPrompt(requireSession(params));
      case "_vain/action": return applyAction(requireSession(params));
      default: throw new RpcError(-32601, "Method not found.");
    }
  }

  function dispatch(line: string) {
    let message: JsonObject | undefined;
    try { message = object(JSON.parse(line)); }
    catch { error(null, -32700, "Invalid JSON."); return; }
    if (message && permission?.id === message.id && (!("method" in message) || "result" in message || "error" in message)) {
      acceptPermission(message);
      return;
    }
    if (message?.jsonrpc !== "2.0") { error(null, -32600, "Invalid request."); return; }
    if (!("method" in message) && ("result" in message || "error" in message)) return; // stale response
    const { id, method } = message;
    if (typeof method !== "string" || id !== undefined && !isId(id)) { error(null, -32600, "Invalid request."); return; }
    const params = object(message.params);
    if (id === undefined) {
      if (method === "session/cancel" && sessionId && params?.sessionId === sessionId) cancel();
      return;
    }
    if ("params" in message && !params) { error(id, -32602, "Expected named parameters."); return; }
    void request(method, params).then(result => {
      if (method === "session/prompt" || method === "_vain/action" && !c.submissionPending) publish();
      send({ id, result });
      if (method === "session/new") publish();
    }, failure => {
      if (!(failure instanceof RpcError)) c.report(failure);
      error(id, failure instanceof RpcError ? failure.code : -32603,
        failure instanceof RpcError ? failure.message : "Vain bridge request failed.");
    });
  }

  stdin.on("data", (chunk: Buffer) => {
    for (let start = 0; start < chunk.length && !closed;) {
      const end = chunk.indexOf(10, start);
      const piece = chunk.subarray(start, end === -1 ? chunk.length : end);
      length += piece.length;
      if (length > maxInput) {
        error(null, -32600, "Input line exceeds bridge limit.");
        shutdown();
        return;
      }
      chunks.push(piece);
      if (end === -1) return;
      const line = Buffer.concat(chunks, length).toString("utf8").trim();
      chunks = [];
      length = 0;
      if (line) dispatch(line);
      start = end + 1;
    }
  });
  stdin.on("end", shutdown).on("close", shutdown).on("error", shutdown);
  stdout.on("error", shutdown).on("drain", () => { blocked = false; publish(); });
  process.once("SIGINT", shutdown).once("SIGTERM", shutdown);
}

const [workspace, stateDir, profile, model, ...extra] = process.argv.slice(2);
if (!workspace || !isAbsolute(workspace) || !stateDir || !isAbsolute(stateDir) ||
  (profile !== "" && profile !== "personal" && profile !== "work") || model === undefined || extra.length) {
  process.stderr.write("Usage: node server.js WORKSPACE_ABSOLUTE STATE_DIR_ABSOLUTE PROFILE_OR_EMPTY MODEL_OR_EMPTY\n");
  process.exitCode = 2;
} else {
  serve(new Conversation(workspace, stateDir, profile || undefined, model || undefined));
}
