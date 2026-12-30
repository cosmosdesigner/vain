import { setTimeout as sleep } from "node:timers/promises";
import { ToolError } from "./tool-error.js";

export type ProviderFailureKind = "context-overflow" | "rate-limit" | "incomplete-stream" |
  "connection-failure" | "unavailable" | "idle-timeout" | "cancelled" | "other";

export class ProviderHttpError extends ToolError {
  constructor(message: string, readonly status: number, readonly retryAfter: string | null,
    readonly contextExceeded = false) {
    super(contextExceeded ? "context_length_exceeded" : status === 429 ? "rate_limit" :
      [502, 503, 504].includes(status) ? "provider_unavailable" : "provider_http_error", message);
  }
}

export function isContextOverflow(code: unknown): boolean {
  return typeof code === "string" &&
    ["context_length_exceeded", "context_window_exceeded", "exceed_context_size", "prompt_too_long"].includes(code);
}

export async function providerHttpError(response: Response, provider: string): Promise<ProviderHttpError> {
  let contextExceeded = false;
  if ([400, 413, 422].includes(response.status) && response.body) {
    const reader = response.body.getReader();
    try {
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (size <= 8192) {
        const { done, value } = await reader.read();
        if (done) {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          contextExceeded = [body?.error?.code, body?.error?.type, body?.code].some(isContextOverflow);
          break;
        }
        size += value.byteLength;
        if (size <= 8192) chunks.push(value);
      }
    } catch { /* An opaque rejection is not evidence of context overflow. */ }
    finally { void reader.cancel().catch(() => undefined); }
  } else void response.body?.cancel().catch(() => undefined);
  return new ProviderHttpError(`${provider} request failed (HTTP ${response.status}).`,
    response.status, response.headers.get("retry-after"), contextExceeded);
}

export function providerFailureKind(error: unknown, idle = false): ProviderFailureKind {
  if (idle) return "idle-timeout";
  if (error instanceof ProviderHttpError) {
    if (error.contextExceeded) return "context-overflow";
    if (error.status === 429) return "rate-limit";
    if ([502, 503, 504].includes(error.status)) return "unavailable";
  }
  const code = error instanceof ToolError ? error.code : typeof error === "string" ? error : undefined;
  if (code && isContextOverflow(code)) return "context-overflow";
  if (code && ["truncated", "incomplete", "invalid_stream"].includes(code)) return "incomplete-stream";
  if (code === "provider_idle_timeout") return "idle-timeout";
  if (code === "rate_limit" || code === "rate_limit_exceeded") return "rate-limit";
  if (code === "provider_connection_failure") return "connection-failure";
  if (code === "provider_unavailable") return "unavailable";
  if (code === "cancelled" || (error instanceof Error && error.name === "AbortError")) return "cancelled";
  if (error instanceof TypeError && error.cause && typeof error.cause === "object" &&
      "code" in error.cause && ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET"]
        .includes(String(error.cause.code))) return "connection-failure";
  return "other";
}

/** Normalize trusted network error classifications without carrying opaque transport details. */
export async function fetchProvider(fetcher: typeof fetch, input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1]): Promise<Response> {
  init?.signal?.throwIfAborted();
  try { return await fetcher(input, init); }
  catch (error) {
    init?.signal?.throwIfAborted();
    if (providerFailureKind(error) === "connection-failure") {
      throw new ToolError("provider_connection_failure", "Connection to the configured provider failed.");
    }
    throw error;
  }
}

/** Present only at a turn boundary. The caller supplies consecutive outcomes for the same route. */
export function providerSwitchSuggestion(failures: readonly ProviderFailureKind[]): string | undefined {
  const recent = failures.slice(-2);
  if (recent.length === 2 && recent.every((kind) =>
    ["connection-failure", "unavailable", "idle-timeout", "incomplete-stream"].includes(kind))) {
    return "This model failed on consecutive turns. Review /models before the next turn; no switch was made.";
  }
}

export function providerRetryDelay(error: unknown, idle: boolean, attempt: number): number | undefined {
  if (!Number.isInteger(attempt) || attempt < 0 || attempt >= 3 || (idle && attempt >= 1)) return;
  const kind = providerFailureKind(error, idle);
  if (!["idle-timeout", "rate-limit", "unavailable", "connection-failure"].includes(kind)) return;
  const backoff = Math.round(2000 * 2 ** attempt * (0.9 + Math.random() * 0.2));
  if (idle) return backoff;
  if (error instanceof ProviderHttpError) {
    if (![429, 502, 503, 504].includes(error.status)) return;
    const header = error.retryAfter?.trim();
    const requested = !header ? 0 : /^\d+$/.test(header)
      ? Number(header) * 1000 : Date.parse(header) - Date.now();
    // Forgo a retry rather than contacting the server earlier than requested.
    const delay = Math.max(backoff, Number.isNaN(requested) ? 0 : requested);
    return delay <= 60_000 ? delay : undefined;
  }
  if (kind === "connection-failure") return backoff;
}

export async function waitForProviderRetry(delay: number, signal: AbortSignal): Promise<void> {
  await sleep(delay, undefined, { signal });
}
