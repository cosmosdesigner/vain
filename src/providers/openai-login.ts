import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname } from "node:path";
import { fetchProvider, isContextOverflow, providerHttpError } from "../core/provider-retry.js";
import { ToolError } from "../core/tool-error.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import type { InternalRequest, StreamEvent } from "./internal-types.js";
import { streamLines } from "./stream-lines.js";

const AUTHORIZATION_ENDPOINT = "https://auth.openai.com/api/accounts/authorize";
const TOKEN_ENDPOINT = "https://auth.openai.com/api/accounts/oauth/token";
const API_ENDPOINT = "https://api.openai.com/v1";
const SHARING_SCOPE = "chatgpt.tokens.use.direct";
const credentialPath = () => `${process.env.HOME ?? "."}/.config/vain/chatgpt.json`;
export class ChatGPTDiscoveryError extends ToolError {
  constructor(message: string, code = "chatgpt_discovery_failed") { super(code, message); }
}

export type ChatGPTSessionStatus = "signed-out" | "expired" | "account-changed" |
  "plan-incompatible" | "credential-unavailable" | "connected";

const sessionMessages = {
  "signed-out": "No active ChatGPT session. Connect the account in /models.",
  expired: "ChatGPT session expired. Connect the account again in /models.",
  "account-changed": "ChatGPT account changed. Restart Vain after reconnecting and review outbound consent again.",
  "plan-incompatible": "ChatGPT plan permission is not granted. Connect an eligible account in /models.",
  "credential-unavailable": "Could not read the ChatGPT login. Check the local credential store or reconnect in /models.",
} satisfies Record<Exclude<ChatGPTSessionStatus, "connected">, string>;
const sessionError = (status: keyof typeof sessionMessages) =>
  new ChatGPTDiscoveryError(sessionMessages[status], `chatgpt_${status.replaceAll("-", "_")}`);

function requestError(status: number, operation: string): ChatGPTDiscoveryError {
  if (status === 401) return sessionError("expired");
  if (status === 429) return new ChatGPTDiscoveryError(`ChatGPT rate limit (HTTP 429) during ${operation}. Try again later.`, "rate_limit");
  if (status === 403) return new ChatGPTDiscoveryError(`ChatGPT denied ${operation} (HTTP 403). Check plan and model access.`, "chatgpt_plan_incompatible");
  return new ChatGPTDiscoveryError(`OpenAI ${operation} failed (HTTP ${status}).`);
}

/** Presence only: never opens a credential file or contacts OpenAI. */
export async function localLoginStatus() {
  if (process.platform === "darwin") return "keychain-not-probed";
  try {
    const entry = await lstat(credentialPath());
    return entry.isFile() && entry.uid === process.getuid?.() && !(entry.mode & 0o077)
      ? "local-record-present-unverified" : "unsafe-local-record";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "no-local-record" : "local-record-unavailable";
  }
}

export interface Credentials {
  clientId: string; hostId: string; accessToken: string; refreshToken: string;
  idToken: string; expiresAt: number; scopes: string[];
}

export interface CredentialStore {
  load(): Promise<Credentials | undefined>;
  save(credentials: Credentials): Promise<void>;
  clear(): Promise<void>;
}

function validCredentials(record: unknown): record is Credentials {
  if (!record || typeof record !== "object") return false;
  const c = record as Credentials;
  return [c.hostId, c.clientId, c.accessToken, c.refreshToken, c.idToken]
    .every((field) => typeof field === "string" && field.length > 0) &&
    Number.isFinite(c.expiresAt) && Array.isArray(c.scopes) && c.scopes.every((scope) => typeof scope === "string");
}

function idClaims(idToken: string): { nonce?: unknown; sub?: unknown } | undefined {
  try { return JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) ?? undefined; }
  catch { return undefined; }
}

// These tokens come from the trusted token endpoint. The subject is a change
// detector, not independent JWT signature validation or a user-visible identifier.
function accountKey(credentials: Credentials): string {
  const subject = idClaims(credentials.idToken ?? "")?.sub;
  return JSON.stringify([credentials.clientId, typeof subject === "string" && subject ?
    ["sub", subject] : ["legacy-token", credentials.idToken]]);
}

class KeychainStore implements CredentialStore {
  constructor(private readonly hostId: string) {}

  private async entry() {
    const { AsyncEntry } = await import("@napi-rs/keyring");
    return new AsyncEntry("com.cosmosdesigner.vain.chatgpt", this.hostId);
  }

  async load() {
    try {
      const value = await (await this.entry()).getPassword();
      if (value === null) return undefined;
      const record = JSON.parse(value) as Credentials;
      if (!validCredentials(record) || record.hostId !== this.hostId) throw new Error();
      return record;
    } catch { throw new Error("Cannot read the Vain login from macOS Keychain."); }
  }

  async save(credentials: Credentials) {
    try { await (await this.entry()).setPassword(JSON.stringify(credentials)); }
    catch { throw new Error("Cannot save the Vain login in macOS Keychain."); }
  }

  async clear() {
    try { await (await this.entry()).deleteCredential(); }
    catch { throw new Error("Cannot remove the Vain login from macOS Keychain."); }
  }
}

/** Owner-only file fallback for development platforms outside macOS. */
export class FileCredentialStore implements CredentialStore {
  constructor(private readonly file: string) {}
  
  async load() {
    try {
      const handle = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > 64 * 1024) throw new Error();
        const record: unknown = JSON.parse(await handle.readFile("utf8"));
        if (!validCredentials(record)) throw new Error();
        return record;
      } finally { await handle.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error("Cannot read the owner-only Vain login.");
    }
  }
  
  async save(credentials: Credentials) {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    const handle = await open(temporary, "wx", 0o600);
    try {
      try { await handle.writeFile(JSON.stringify(credentials)); }
      finally { await handle.close(); }
      await rename(temporary, this.file);
    }
    finally { await unlink(temporary).catch(() => undefined); }
  }
  
  async clear() {
    try { await unlink(this.file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Cannot remove the owner-only Vain login.");
    }
  }
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export class OpenAILogin {
  readonly id = "openai-responses";
  readonly hostId: string;
  private renewing?: Promise<boolean>;
  private boundAccount?: string;
  private generation = 0;
  private signingOut = false;
  private loggingIn = false;
  private readonly verifiedTools = new Map<string, string>();
  private readonly guardedTools = new Set<string>();
  private pending?: { state: string; verifier: string; redirectUri: string; nonce: string };
  
  private readonly store: CredentialStore;

  constructor(store?: CredentialStore, hostId = `urn:uuid:${randomUUID()}`, private readonly transport: typeof fetch = fetch) {
    this.hostId = hostId;
    this.store = store ?? (process.platform === "darwin" ? new KeychainStore(hostId) : new FileCredentialStore(credentialPath()));
  }

  async authorizationUrl(redirectUri: string): Promise<{ url: string; state: string; verifier: string }> {
    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const nonce = randomBytes(24).toString("base64url");
    this.pending = { state, verifier, redirectUri, nonce };
    const params = new URLSearchParams({
      client_id: "dynamic_agent_client", agent_name_hint: "Vain", ext_agent_host_id: this.hostId,
      response_type: "code", redirect_uri: redirectUri,
      scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
      resource: API_ENDPOINT, state, nonce,
      code_challenge_method: "S256", code_challenge: pkceChallenge(verifier),
    });
    return { url: `${AUTHORIZATION_ENDPOINT}?${params}`, state, verifier };
  }

  /** Run the official Sign in with ChatGPT loopback flow. */
  async login(signal: AbortSignal = new AbortController().signal): Promise<boolean> {
    signal.throwIfAborted();
    if (this.loggingIn || this.signingOut) throw new Error("ChatGPT sign-in or sign-out already in progress.");
    this.loggingIn = true;
    signal = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
    const redirectPath = "/auth/callback";
    let expectedState: string | undefined;
    let port = 0;
    let resolveCallback!: (value: { code: string; clientId: string }) => void;
    let rejectCallback!: (error: Error) => void;
    const callback = new Promise<{ code: string; clientId: string }>((resolve, reject) => {
      resolveCallback = resolve; rejectCallback = reject;
    });
    void callback.catch(() => undefined); // Cancellation can arrive before the browser opens.
    const server = createServer((request, response) => {
      try {
        const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
        if (request.method !== "GET" || url.pathname !== redirectPath) {
          response.writeHead(404).end("Not found"); return;
        }
        if (!expectedState || url.searchParams.get("state") !== expectedState) {
          response.writeHead(400).end("Invalid sign-in state"); return;
        }
        if (url.searchParams.get("error")) {
          response.writeHead(200).end("Sign in was cancelled or declined. You can close this tab.");
          rejectCallback(new Error(url.searchParams.get("error") === "access_denied"
            ? "ChatGPT access was declined." : "ChatGPT sign-in was cancelled."));
          return;
        }
        const code = url.searchParams.get("code");
        const clientId = url.searchParams.get("client_id");
        if (!code || !clientId || clientId === "dynamic_agent_client") {
          response.writeHead(400).end("ChatGPT registration did not complete.");
          rejectCallback(new Error("ChatGPT registration did not complete."));
          return;
        }
        response.end("Vain is finishing the ChatGPT connection. You can close this tab.");
        resolveCallback({ code, clientId });
      } catch { response.writeHead(400).end("Invalid callback"); }
    });
    const close = () => { server.close(); server.closeAllConnections(); };
    const abort = () => rejectCallback(new Error("ChatGPT sign-in was cancelled."));
    signal.addEventListener("abort", abort, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host: "127.0.0.1", port: 0 }, () => {
          const address = server.address();
          port = address && typeof address !== "string" ? address.port : 0;
          resolve();
        });
      });
      signal.throwIfAborted();
      const redirectUri = `http://127.0.0.1:${port}${redirectPath}`;
      const authorization = await this.authorizationUrl(redirectUri);
      const url = new URL(authorization.url);
      expectedState = authorization.state;
      signal.throwIfAborted();
      const open = await new Promise<boolean>((resolve) => {
        const child = spawn("open", [url.toString()], { stdio: "ignore", shell: false, signal });
        child.once("error", () => resolve(false));
        child.once("exit", (code) => resolve(code === 0));
      });
      signal.throwIfAborted();
      if (!open) console.error(`Abra este URL no browser:\n${url}`);
      const result = await callback;
      signal.throwIfAborted();
      return await this.exchangeCode(result.code, result.clientId, redirectUri, authorization.state, authorization.verifier, signal);
    } finally {
      this.loggingIn = false;
      this.pending = undefined;
      signal.removeEventListener("abort", abort);
      close();
    }
  }

  async exchangeCode(code: string, clientId: string, redirectUri: string, state: string, verifier: string, signal?: AbortSignal): Promise<boolean> {
    const pending = this.pending;
    if (!pending || pending.state !== state || pending.verifier !== verifier || pending.redirectUri !== redirectUri || this.signingOut) {
      throw new Error("OAuth state or PKCE verification failed");
    }
    this.pending = undefined;
    const generation = this.generation;
    signal?.throwIfAborted();
    const response = await fetchProvider(this.transport, TOKEN_ENDPOINT, {
      method: "POST", redirect: "error",
      signal,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri, resource: API_ENDPOINT }),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw requestError(response.status, "token exchange");
    }
    const token = await response.json().catch(() => undefined) as { id_token?: string } | undefined;
    const payload = typeof token?.id_token === "string" ? idClaims(token.id_token) : undefined;
    if (typeof payload?.sub !== "string" || !payload.sub) throw new Error("OAuth ID token validation failed");
    if (payload?.nonce !== pending.nonce) throw new Error("OAuth nonce verification failed");
    signal?.throwIfAborted();
    if (generation !== this.generation) throw sessionError("account-changed");
    return this.saveTokens(clientId, token);
  }

  async saveTokens(clientId: string, data: unknown, previous?: Credentials): Promise<boolean> {
    if (!data || typeof data !== "object") throw new Error("Invalid OpenAI token response");
    const token = data as Record<string, unknown>;
    const refreshToken = token.refresh_token ?? previous?.refreshToken;
    const idToken = token.id_token ?? previous?.idToken;
    const lifetime = token.expires_in ?? 3600;
    if (!clientId || typeof token.access_token !== "string" || !token.access_token ||
        typeof refreshToken !== "string" || !refreshToken || typeof idToken !== "string" || !idToken ||
        typeof lifetime !== "number" || !Number.isFinite(Date.now() + lifetime * 1000) || lifetime <= 0 ||
        (token.scope !== undefined && typeof token.scope !== "string")) {
      throw new Error("Invalid OpenAI token response");
    }
    const credentials: Credentials = {
      clientId, hostId: this.hostId, accessToken: token.access_token, refreshToken,
      idToken, expiresAt: Date.now() + lifetime * 1000,
      scopes: typeof token.scope === "string" ? token.scope.split(" ").filter(Boolean) : previous?.scopes ?? [],
    };
    if (this.signingOut) throw sessionError("signed-out");
    if (previous && accountKey(previous) !== accountKey(credentials)) throw sessionError("account-changed");
    await this.store.save(credentials);
    if (!previous) {
      // Reconnecting may replace the stored account, but must not overwrite
      // this client's binding while any earlier consent could still be active.
      this.generation++;
      this.boundAccount ??= accountKey(credentials);
      this.clearToolVerification();
    }
    return credentials.scopes.includes(SHARING_SCOPE);
  }

  async discover(fetcher: typeof fetch = this.transport, requireSession = false, signal?: AbortSignal,
    allowRefresh = requireSession): Promise<{ id: string; name: string; runtime: "openai"; template: string; supportsTools: boolean; supportsStreaming: boolean }[]> {
    let credentials: Credentials | undefined;
    try { credentials = await this.activeSession(signal, allowRefresh); }
    catch (error) {
      if (!requireSession && error instanceof ChatGPTDiscoveryError) return [];
      throw error;
    }
    signal?.throwIfAborted();
    if (!credentials?.scopes.includes(SHARING_SCOPE)) {
      if (requireSession) throw sessionError(credentials ? "plan-incompatible" : "signed-out");
      return [];
    }
    const account = this.bindAccount(credentials);
    const response = await fetchProvider(fetcher, `${API_ENDPOINT}/models`, {
      signal, redirect: "error", headers: { authorization: `Bearer ${credentials.accessToken}` },
    });
    signal?.throwIfAborted();
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw requestError(response.status, "model discovery");
    }
    const invalid = new ChatGPTDiscoveryError("OpenAI returned an invalid model catalogue.");
    const body = await response.json().catch(() => { throw invalid; }) as { models?: unknown; data?: unknown };
    signal?.throwIfAborted();
    // ChatGPT plan OAuth uses a visibility-filtered catalogue, unlike the standard API.
    const plan = body?.models !== undefined;
    const entries: unknown = plan ? body.models : body?.data;
    if (!Array.isArray(entries)) throw invalid;
    const validText = (value: unknown): value is string => typeof value === "string" &&
      value.length <= 256 && !!value.trim() && !/[\x00-\x1f\x7f-\x9f]/.test(value);
    return entries.flatMap((entry) => {
      if (!entry || typeof entry !== "object") throw invalid;
      if (plan && entry.visibility !== "list") return [];
      const id: unknown = plan ? entry.slug : entry.id;
      const name: unknown = plan ? entry.display_name : entry.name;
      if (!validText(id)) throw invalid;
      return [{ id, name: validText(name) ? name : id, runtime: "openai" as const,
        template: "responses", supportsTools: this.verifiedTools.get(id) === account,
        supportsStreaming: true }];
    });
  }

  requireToolVerification(model: string, required: boolean) {
    if (required) this.guardedTools.add(model);
    else this.guardedTools.delete(model);
  }
  clearToolVerification() { this.verifiedTools.clear(); }
  async hasToolVerification(model: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const verified = this.verifiedTools.get(model);
    if (!verified) return false;
    const credentials = await this.activeSession(signal, false);
    signal?.throwIfAborted();
    return !!credentials && accountKey(credentials) === verified;
  }

  async verifyTools(model: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const credentials = await this.activeSession(signal);
    if (!credentials) throw sessionError("signed-out");
    const account = this.bindAccount(credentials);
    this.verifiedTools.delete(model);
    const name = "vain_check";
    const marker = "vain_probe_ok";
    const instruction = "Call the vain_check function with an empty object, then reply with exactly the returned value.";
    const messages: InternalRequest["messages"] = [{ role: "user", content: instruction }];
    const tools = [{ name, description: "Return a synthetic compatibility marker; no external effects.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false } }] as const;
    const probe = async (withTools: boolean) => {
      const current = await this.activeSession(signal);
      if (!current || accountKey(current) !== account) throw sessionError("account-changed");
      const calls: Extract<StreamEvent, { type: "tool-call" }>[] = [];
      let completed = false, text = "";
      for await (const event of this.streamWithSession({ model, messages, tools: withTools ? [...tools] : [] },
        current, signal, this.transport)) {
        if (event.type === "error") {
          const code = event.code ?? "stream_error";
          throw new Error(`ChatGPT tool test did not complete (${code}).`);
        }
        if (event.type === "tool-call") calls.push(event);
        if (event.type === "delta") text = (text + event.content).slice(0, 256);
        if (event.type === "complete") completed = true;
      }
      if (!completed) throw new Error("ChatGPT tool test did not complete.");
      return { calls, text };
    };
    const { calls } = await probe(true);
    const call = calls[0];
    if (calls.length !== 1 || call.name !== name || !/^\{\s*\}$/.test(call.argumentsRaw.trim())) {
      throw new Error("ChatGPT did not return the expected synthetic function call.");
    }
    messages.push({ role: "assistant", toolName: name, toolCallId: call.callId, content: call.argumentsRaw },
      { role: "tool", toolCallId: call.callId, content: marker });
    const result = await probe(false);
    if (result.calls.length || result.text.trim() !== marker) throw new Error("ChatGPT did not confirm the synthetic function result.");
    signal.throwIfAborted();
    const current = await this.activeSession(signal, false);
    if (!current || accountKey(current) !== account) throw sessionError("account-changed");
    this.verifiedTools.set(model, account);
  }

  async *stream(config: InternalRequest, signal?: AbortSignal, fetcher: typeof fetch = this.transport,
    onActivity?: () => void): AsyncIterable<StreamEvent> {
    signal?.throwIfAborted();
    if (!config.model?.trim()) throw new Error("Select an eligible OpenAI model first");
    const credentials = await this.activeSession(signal);
    signal?.throwIfAborted();
    if (!credentials) throw sessionError("signed-out");
    if (!credentials.scopes.includes(SHARING_SCOPE)) throw sessionError("plan-incompatible");
    if (this.guardedTools.has(config.model) &&
      this.verifiedTools.get(config.model) !== accountKey(credentials)) {
      throw new Error("Validate this model's tools for the connected account in /models.");
    }
    this.bindAccount(credentials);
    yield* this.streamWithSession(config, credentials, signal, fetcher, onActivity);
  }

  private async *streamWithSession(config: InternalRequest, credentials: Credentials, signal: AbortSignal | undefined,
    fetcher: typeof fetch, onActivity?: () => void): AsyncIterable<StreamEvent> {
    signal?.throwIfAborted();
    
    for (const { name, inputSchema } of config.tools ?? []) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || !inputSchema || typeof inputSchema !== "object" || Array.isArray(inputSchema)) {
        throw new Error(`Tool cannot be represented in OpenAI Responses: ${JSON.stringify(name.slice(0, 80))}.`);
      }
    }
    const inputMessages = config.messages;

    const response = await fetchProvider(fetcher, `${API_ENDPOINT}/responses`, {
      method: "POST", signal, redirect: "error", headers: { authorization: `Bearer ${credentials.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: config.model,
        input: inputMessages.filter((message) => message.role !== "system").map((message) => message.role === "tool"
          ? { type: "function_call_output", call_id: message.toolCallId, output: message.content }
          : message.role === "assistant" && message.toolCallId
             ? { type: "function_call", call_id: message.toolCallId, namespace: "vain", name: message.toolName, arguments: message.content }
            : { type: "message", role: message.role, content: message.content }),
        instructions: config.systemPrompt ?? inputMessages.find((msg) => msg.role === "system")?.content,
         tools: config.tools?.length ? [{ type: "namespace", name: "vain", description: "Local Vain tools",
           tools: config.tools.map(({ name, description, inputSchema }) =>
             ({ type: "function", name, description, parameters: inputSchema, strict: false })) }] : undefined,
        store: false,
        stream: true,
      }),
    });
    
    if (!response.ok) {
      if ([401, 403, 429].includes(response.status)) {
        void response.body?.cancel().catch(() => undefined);
        throw requestError(response.status, "inference");
      }
      throw await providerHttpError(response, "OpenAI Responses");
    }
    if (!response.body) throw new Error("OpenAI returned no stream");
    onActivity?.();
    
    const calls = new Map<string, { name: string; argumentsRaw: string; callId: string }>();
    for await (const line of streamLines(response.body)) {
      signal?.throwIfAborted();
      if (!line.startsWith("data:")) continue;
      const value = line.slice(5).trim();
      if (value === "[DONE]") break;
      let event;
      try { event = JSON.parse(value); } catch { throw new ToolError("invalid_stream", "Invalid OpenAI stream frame."); }
      if (!event || typeof event.type !== "string") throw new ToolError("invalid_stream", "Invalid OpenAI stream frame.");
      if (typeof event.type === "string" && event.type.startsWith("response.")) onActivity?.();
      if (event.type === "response.output_text.delta") {
        if (typeof event.delta !== "string") throw new Error("Invalid OpenAI text delta");
        yield { type: "delta", content: event.delta };
      }
      if (["response.output_item.added", "response.output_item.done"].includes(event.type) && event.item?.type === "function_call") {
        const itemId = event.item.id ?? event.item.call_id;
        const previous = calls.get(itemId);
         if (typeof itemId !== "string" || !itemId || itemId.length > 256 ||
             (event.item.namespace !== undefined && event.item.namespace !== "vain") ||
            (previous?.callId && event.item.call_id && previous.callId !== event.item.call_id) ||
            (previous?.name && event.item.name && previous.name !== event.item.name)) {
          throw new Error("Invalid OpenAI tool identity");
        }
        calls.set(itemId, { name: event.item.name ?? previous?.name ?? "",
          argumentsRaw: event.item.arguments ?? previous?.argumentsRaw ?? "",
          callId: event.item.call_id ?? previous?.callId ?? "" });
      }
      if (["response.function_call_arguments.delta", "response.function_call_arguments.done"].includes(event.type)) {
        const current = calls.get(event.item_id);
        if (!current || (event.call_id && current.callId && event.call_id !== current.callId) ||
            (event.type.endsWith(".delta") && typeof event.delta !== "string")) {
          throw new Error("Invalid OpenAI tool argument fragment");
        }
        current.argumentsRaw = event.type.endsWith(".done")
          ? event.arguments ?? current.argumentsRaw : current.argumentsRaw + (event.delta ?? "");
        calls.set(event.item_id, current);
      }
      if (calls.size > 256 || [...calls.values()].some((call) =>
        typeof call.argumentsRaw !== "string" || typeof call.name !== "string" || typeof call.callId !== "string" ||
        call.argumentsRaw.length > 64 * 1024 || call.name.length > 256 || call.callId.length > 256)) {
        yield { type: "error", message: "OpenAI tool-call stream limit reached", code: "tool_call_limit" };
        return;
      }
      if (event.type === "response.completed") {
        if ((event.response?.status && event.response.status !== "completed") ||
            [...calls.values()].some((call) => !call.name.trim() || !call.callId.trim() || !call.argumentsRaw.trim()) ||
            new Set([...calls.values()].map(({ callId }) => callId)).size !== calls.size) {
          yield { type: "error", message: "Incomplete OpenAI response", code: "incomplete" };
          return;
        }
        for (const call of calls.values()) yield { type: "tool-call", ...call };
        const usage = event.response?.usage;
        yield { type: "complete", ...(usage && [usage.input_tokens, usage.output_tokens].every((n) => Number.isSafeInteger(n) && n >= 0)
          ? { usage: { input: usage.input_tokens, output: usage.output_tokens } } : {}) };
        return;
      }
      if (["response.failed", "response.incomplete", "error"].includes(event.type)) {
        const code = event.response?.error?.code ?? event.code;
        if (code === "rate_limit_exceeded") {
          yield { type: "error", message: "ChatGPT rate limit during inference. Try again later.", code: "rate_limit" };
        } else {
          yield { type: "error", message: event.type, code: isContextOverflow(code) ? "context_length_exceeded" : "incomplete" };
        }
        return;
      }
    }
    yield { type: "error", message: "truncated OpenAI stream", code: "truncated" };
  }

  /** Local credential status only; no refresh, discovery, or account identifier. */
  async sessionStatus(): Promise<ChatGPTSessionStatus> {
    try {
      const current = await this.session();
      if (!current) return "signed-out";
      if (!current.scopes.includes(SHARING_SCOPE)) return "plan-incompatible";
      return current.expiresAt <= Date.now() ? "expired" : "connected";
    } catch (error) {
      return error instanceof ChatGPTDiscoveryError && error.code === "chatgpt_account_changed"
        ? "account-changed" : "credential-unavailable";
    }
  }

  /** Bind the current account before asking for outbound consent (no network). */
  async prepareInference(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const current = await this.session();
    signal?.throwIfAborted();
    if (!current) throw sessionError("signed-out");
    if (!current.scopes.includes(SHARING_SCOPE)) throw sessionError("plan-incompatible");
    this.bindAccount(current);
  }

  private bindAccount(current: Credentials) {
    const account = accountKey(current);
    if (this.boundAccount !== undefined && this.boundAccount !== account) throw sessionError("account-changed");
    return this.boundAccount ??= account;
  }

  private async activeSession(signal?: AbortSignal, allowRefresh = true) {
    signal?.throwIfAborted();
    const current = await this.session();
    signal?.throwIfAborted();
    if (!current) return undefined;
    if (!current.scopes.includes(SHARING_SCOPE)) throw sessionError("plan-incompatible");
    this.bindAccount(current);
    if (current.expiresAt <= Date.now()) {
      if (!allowRefresh || !await this.refresh(signal)) throw sessionError("expired");
      const renewed = await this.session();
      signal?.throwIfAborted();
      if (!renewed || renewed.expiresAt <= Date.now()) throw sessionError("expired");
      if (!renewed.scopes.includes(SHARING_SCOPE)) throw sessionError("plan-incompatible");
      return renewed;
    }
    return current;
  }

  async refresh(signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const pending = this.renewing ??= this.renew(signal).finally(() => { this.renewing = undefined; });
    if (!signal) return pending;
    return new Promise<boolean>((resolve, reject) => {
      const cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      void pending.then((refreshed) => {
        signal.removeEventListener("abort", cancel);
        if (signal.aborted) cancel();
        else resolve(refreshed);
      }, (error) => {
        signal.removeEventListener("abort", cancel);
        reject(error);
      });
      if (signal.aborted) cancel();
    });
  }

  private async renew(parent?: AbortSignal): Promise<boolean> {
    const current = await this.session();
    if (!current?.refreshToken || !current.scopes.includes(SHARING_SCOPE)) return false;
    this.bindAccount(current);
    const signal = AbortSignal.any([...(parent ? [parent] : []), AbortSignal.timeout(10_000)]);
    signal.throwIfAborted();
    const response = await fetchProvider(this.transport, TOKEN_ENDPOINT, {
      method: "POST", redirect: "error", signal,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: current.clientId, refresh_token: current.refreshToken, resource: API_ENDPOINT }),
    });
    signal.throwIfAborted();
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 400 || response.status === 401) return false;
      throw requestError(response.status, "session renewal");
    }
    const data: unknown = await response.json().catch(() => undefined);
    const latest = await this.session();
    signal.throwIfAborted();
    if (!latest || accountKey(latest) !== accountKey(current)) throw sessionError("account-changed");
    if (latest.refreshToken !== current.refreshToken) return latest.expiresAt > Date.now();
    if (!await this.saveTokens(current.clientId, data, current)) throw sessionError("plan-incompatible");
    return true;
  }

  async logout(): Promise<void> {
    if (this.loggingIn || this.signingOut) throw new Error("ChatGPT sign-in or sign-out already in progress.");
    this.signingOut = true;
    this.pending = undefined;
    this.generation++;
    this.clearToolVerification();
    try { await this.revokeSession(); }
    finally { this.signingOut = false; }
    // Keep the account binding: a new record written by another process is
    // not authorization to send this client's workspace data to that account.
  }

  private async revokeSession() {
    await this.renewing?.catch(() => false);
    const credentials = await this.store.load();
    if (credentials?.hostId !== this.hostId ||
        (this.boundAccount !== undefined && this.boundAccount !== accountKey(credentials))) return;
    this.bindAccount(credentials);
    if (credentials?.refreshToken) {
      try {
        const signal = AbortSignal.timeout(5000);
        const configuration = await this.transport("https://auth.openai.com/.well-known/openid-configuration", { signal, redirect: "error" }).then((response) => response.json()) as { revocation_endpoint?: string };
        if (configuration.revocation_endpoint && new URL(configuration.revocation_endpoint).origin === "https://auth.openai.com") {
          await this.transport(configuration.revocation_endpoint, {
            method: "POST", signal, redirect: "error",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ token: credentials.refreshToken, token_type_hint: "refresh_token", client_id: credentials.clientId }),
          });
        }
      } catch {
        // Local logout still prevents further use if remote revocation is unavailable.
      }
    }
    // The fallback file is shared; another profile may have signed in during revocation.
    const latest = await this.store.load();
    if (!latest || latest.hostId !== this.hostId || accountKey(latest) !== accountKey(credentials) ||
        latest.refreshToken !== credentials.refreshToken) return;
    await this.store.clear();
  }

  private async session() {
    if (this.signingOut || this.loggingIn) return undefined;
    const generation = this.generation;
    let credentials: Credentials | undefined;
    try { credentials = await this.store.load(); }
    catch { throw sessionError("credential-unavailable"); }
    if (generation !== this.generation) throw sessionError("account-changed");
    if (!credentials) return undefined;
    if (!validCredentials(credentials)) throw sessionError("credential-unavailable");
    if (credentials.hostId !== this.hostId ||
        (this.boundAccount !== undefined && this.boundAccount !== accountKey(credentials))) throw sessionError("account-changed");
    return credentials;
  }
}
