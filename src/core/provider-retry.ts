import { setTimeout as sleep } from "node:timers/promises";

export class ProviderHttpError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfter: string | null,
    readonly contextExceeded = false) {
    super(message);
  }
}

export function isContextOverflow(code: unknown): boolean {
  return ["context_length_exceeded", "context_window_exceeded", "exceed_context_size", "prompt_too_long"].includes(String(code));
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
          contextExceeded = isContextOverflow(body?.error?.code ?? body?.error?.type ?? body?.code);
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

export function providerRetryDelay(error: unknown, idle: boolean, attempt: number): number | undefined {
  if (attempt >= 3 || (idle && attempt >= 1)) return;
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
  if (error instanceof TypeError && error.cause && typeof error.cause === "object" &&
      "code" in error.cause && ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET"]
        .includes(String(error.cause.code))) return backoff;
}

export async function waitForProviderRetry(delay: number, signal: AbortSignal): Promise<void> {
  await sleep(delay, undefined, { signal });
}
