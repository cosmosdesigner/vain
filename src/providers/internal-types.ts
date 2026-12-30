/**
 * Vain · Internal types for provider adapters
 * 
 * These types are converted from the public SDK and adapted to each provider's wire format.
 * Provider-specific shapes stop at this boundary.
 */

// =============================================================================
// STREAM PROVIDER INTERFACE
// =============================================================================

export interface StreamProvider {
  readonly id: string;
  stream(request: InternalRequest, signal?: AbortSignal, fetcher?: typeof fetch, onActivity?: () => void): AsyncIterable<StreamEvent>;
}

// =============================================================================
// INTERNAL EVENT TYPES (provider-loop)
// =============================================================================

export type StreamEvent =
  | { type: "delta"; content: string; thinking?: string }
  | { type: "tool-call"; name: string; argumentsRaw: string; index?: number; callId?: string }
  | { type: "tool-result"; name: string; result: string; index?: number }
  | { type: "complete"; usage?: { input: number; output: number } }
  | { type: "error"; message: string; code?: string };

// =============================================================================
// INTERNAL REQUEST (provider-stream)
// =============================================================================

export interface InternalRequest {
  readonly model: string;
  readonly messages: Array<{ role: "system" | "user" | "assistant" | "tool"; content: string; toolName?: string; toolCallId?: string }>;
  readonly tools?: Array<{ name: string; description: string; inputSchema: Record<string, any>; required?: string[] }>;
  readonly systemPrompt?: string;
}

// =============================================================================
// MODEL CAPABILITY CONVERSION
// =============================================================================

export interface ModelCapability {
  readonly id: string;
  readonly name: string;
  readonly runtime: "ollama" | "llama-server" | "splash" | "openai" | "openrouter";
  readonly template: string;
  /** Adapter/advertised capability; not task evidence or proof for a discovered local model. */
  readonly supportsTools: boolean;
  readonly supportsStreaming: boolean;
}

// =============================================================================
// PROVIDER REGISTRATION (internal)
// =============================================================================

export interface ProviderRegistration {
  readonly id: string;
  readonly name: string;
  readonly modelId?: string;
  readonly baseUrl?: URL;
}
