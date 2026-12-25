import { lstat, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { chmod } from "node:fs/promises";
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

/** Presence only: never opens a credential file or contacts OpenAI. */
export async function localLoginStatus() {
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

/** Owner-only file fallback for development platforms; production macOS should inject KeychainStore. */
export class FileCredentialStore implements CredentialStore {
  constructor(private readonly file: string) {}
  
  async load() {
    try { return JSON.parse(await readFile(this.file, "utf8")) as Credentials; } catch { return undefined; }
  }
  
  async save(credentials: Credentials) {
    await mkdir(new URL(".", `file://${this.file}`).pathname, { recursive: true, mode: 0o700 });
    await writeFile(this.file, JSON.stringify(credentials), { mode: 0o600 });
    await chmod(this.file, 0o600);
  }
  
  async clear() { try { await unlink(this.file); } catch { /* already absent */ } }
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export class OpenAILogin {
  readonly id = "openai-responses";
  readonly hostId: string;
  private credentials?: Credentials;
  private pending?: { state: string; verifier: string; redirectUri: string; nonce: string };
  
  constructor(private readonly store: CredentialStore = new FileCredentialStore(credentialPath()), hostId = `urn:uuid:${randomUUID()}`, private readonly transport: typeof fetch = fetch) {
    this.hostId = hostId;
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
    const redirectPath = "/auth/callback";
    let expectedState: string | undefined;
    let port = 0;
    let resolveCallback!: (value: { code: string; clientId: string }) => void;
    let rejectCallback!: (error: Error) => void;
    const callback = new Promise<{ code: string; clientId: string }>((resolve, reject) => {
      resolveCallback = resolve; rejectCallback = reject;
    });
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
      const redirectUri = `http://127.0.0.1:${port}${redirectPath}`;
      const authorization = await this.authorizationUrl(redirectUri);
      const url = new URL(authorization.url);
      expectedState = authorization.state;
      const open = await new Promise<boolean>((resolve) => {
        const child = spawn("open", [url.toString()], { stdio: "ignore", shell: false });
        child.once("error", () => resolve(false));
        child.once("exit", (code) => resolve(code === 0));
      });
      if (!open) console.error(`Abra este URL no browser:\n${url}`);
      const result = await callback;
      signal.throwIfAborted();
      return await this.exchangeCode(result.code, result.clientId, redirectUri, authorization.state, authorization.verifier, signal);
    } finally {
      signal.removeEventListener("abort", abort);
      close();
    }
  }

  async exchangeCode(code: string, clientId: string, redirectUri: string, state: string, verifier: string, signal?: AbortSignal): Promise<boolean> {
    if (!this.pending || this.pending.state !== state || this.pending.verifier !== verifier || this.pending.redirectUri !== redirectUri) {
      throw new Error("OAuth state or PKCE verification failed");
    }
    signal?.throwIfAborted();
    const response = await this.transport(TOKEN_ENDPOINT, {
      method: "POST",
      signal,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri, resource: API_ENDPOINT }),
    });
    if (!response.ok) throw new Error(`OpenAI token exchange failed (${response.status})`);
    const token = await response.json() as { id_token?: string; access_token?: string; refresh_token?: string; expires_in?: number; scope?: string };
    const pending = this.pending;
    const encodedPayload = String(token.id_token ?? "").split(".")[1];
    let payload: { nonce?: string } | undefined;
    try {
      payload = JSON.parse(Buffer.from(encodedPayload ?? "", "base64url").toString("utf8")) as { nonce?: string };
    } catch {
      throw new Error("OAuth ID token validation failed");
    }
    if (payload?.nonce !== pending.nonce) throw new Error("OAuth nonce verification failed");
    signal?.throwIfAborted();
    this.pending = undefined;
    return this.saveTokens(clientId, token);
  }

  async saveTokens(clientId: string, data: any): Promise<boolean> {
    this.credentials = {
      clientId, hostId: this.hostId, accessToken: data.access_token, refreshToken: data.refresh_token,
      idToken: data.id_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
      scopes: String(data.scope ?? "").split(" ").filter(Boolean),
    };
    await this.store.save(this.credentials);
    return this.credentials?.scopes.includes(SHARING_SCOPE) ?? false;
  }

  async discover(fetcher: typeof fetch = this.transport): Promise<{ id: string; name: string; runtime: "openai"; template: string; supportsTools: boolean; supportsStreaming: boolean }[]> {
    const credentials = await this.session();
    if (!credentials?.scopes.includes(SHARING_SCOPE)) return [];
    const response = await fetcher(`${API_ENDPOINT}/models`, { headers: { authorization: `Bearer ${credentials.accessToken}` } });
    if (!response.ok) throw new Error(`OpenAI model discovery failed (${response.status})`);
    const body = await response.json() as { data?: Array<{ id: string; name?: string }> };
    const models = body.data ?? [];
    return models.map(({ id, name }) => ({ id, name: name ?? id, runtime: "openai" as const, template: "responses", supportsTools: true, supportsStreaming: true }));
  }

  async *stream(request: Partial<InternalRequest> | InternalRequest["messages"], signal?: AbortSignal, fetcher: typeof fetch = this.transport): AsyncIterable<StreamEvent> {
    const credentials = await this.session();
    if (!credentials?.scopes.includes(SHARING_SCOPE)) throw new Error("ChatGPT plan permission is not granted");
    
    const config = Array.isArray(request) ? { messages: request } : request;
    const inputMessages = config.messages ?? [];

    const response = await fetcher(`${API_ENDPOINT}/responses`, {
      method: "POST", signal, redirect: "error", headers: { authorization: `Bearer ${credentials.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: config.model ?? "gpt-5-small",
        input: inputMessages.filter((message) => message.role !== "system").map((message) => message.role === "tool"
          ? { type: "function_call_output", call_id: message.toolCallId, output: message.content }
          : message.role === "assistant" && message.toolCallId
            ? { type: "function_call", call_id: message.toolCallId, name: message.toolName, arguments: message.content }
            : { type: "message", role: message.role, content: message.content }),
        instructions: config.systemPrompt ?? inputMessages.find((msg) => msg.role === "system")?.content,
        additional_tools: config.tools?.map(({ name, description, inputSchema }) =>
          ({ type: "function", function: { name, description, parameters: inputSchema } })),
        store: false,
        stream: true,
      }),
    });
    
    if (!response.ok) throw new Error(`OpenAI Responses request failed (${response.status})`);
    if (!response.body) throw new Error("OpenAI returned no stream");
    
    const calls = new Map<string, { name: string; argumentsRaw: string; callId: string }>();
    for await (const line of streamLines(response.body)) {
      if (!line.startsWith("data:")) continue;
      const value = line.slice(5).trim();
      if (value === "[DONE]") break;
      const event = JSON.parse(value);
      if (event.type === "response.output_text.delta") yield { type: "delta", content: event.delta };
      if (["response.output_item.added", "response.output_item.done"].includes(event.type) && event.item?.type === "function_call") {
        const itemId = event.item.id ?? event.item.call_id;
        calls.set(itemId, { name: event.item.name ?? "", argumentsRaw: event.item.arguments ?? "", callId: event.item.call_id ?? itemId });
      }
      if (["response.function_call_arguments.delta", "response.function_call_arguments.done"].includes(event.type)) {
        const current = calls.get(event.item_id) ?? { name: "", argumentsRaw: "", callId: event.call_id ?? event.item_id };
        current.argumentsRaw = event.type.endsWith(".done")
          ? event.arguments ?? current.argumentsRaw : current.argumentsRaw + (event.delta ?? "");
        calls.set(event.item_id, current);
      }
      if (calls.size > 256 || [...calls.values()].some((call) => call.argumentsRaw.length > 64 * 1024 || call.name.length > 256)) {
        yield { type: "error", message: "OpenAI tool-call stream limit reached", code: "tool_call_limit" };
        return;
      }
      if (event.type === "response.completed") {
        for (const call of calls.values()) yield { type: "tool-call", ...call };
        yield { type: "complete" };
        return;
      }
      if (["response.failed", "response.incomplete", "error"].includes(event.type)) {
        yield { type: "error", message: event.type, code: event.response?.error?.code ?? "incomplete" };
        return;
      }
    }
    yield { type: "error", message: "truncated OpenAI stream", code: "truncated" };
  }

  async refresh(): Promise<boolean> {
    const current = await this.session();
    if (!current) return false;
    const response = await fetch(TOKEN_ENDPOINT, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", client_id: current.clientId, refresh_token: current.refreshToken, resource: API_ENDPOINT }) });
    if (!response.ok) return false;
    return this.saveTokens(current.clientId, await response.json());
  }

  async logout(): Promise<void> {
    const credentials = await this.session();
    if (credentials?.refreshToken) {
      try {
        const configuration = await fetch("https://auth.openai.com/.well-known/openid-configuration").then((response) => response.json()) as { revocation_endpoint?: string };
        if (configuration.revocation_endpoint) {
          await fetch(configuration.revocation_endpoint, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ token: credentials.refreshToken, token_type_hint: "refresh_token", client_id: credentials.clientId }),
          });
        }
      } catch {
        // Local logout still prevents further use if remote revocation is unavailable.
      }
    }
    this.credentials = undefined;
    await this.store.clear();
  }

  private async session() {
    const credentials = this.credentials ??= await this.store.load();
    return credentials?.hostId === this.hostId ? credentials : undefined;
  }
}
