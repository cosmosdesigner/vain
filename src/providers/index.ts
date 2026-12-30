/**
 * Vain · Provider adapters
 *
 * This module exports the backend providers:
 * - ollama-native: Direct streaming to Ollama's /api/chat endpoint
 * - llama-sse: Compatible SSE to llama-server and splash with OpenAI-style chat templates
 * - openai-responses: Sign in with ChatGPT OAuth + Responses API
 * - openrouter-keyed: API-key streaming to OpenRouter's OpenAI-compatible chat completions
 */

export { OllamaProvider } from "./ollama-provider.js";
export { LlamaServerProvider } from "./llama-server-provider.js";
export { SplashProvider } from "./splash-provider.js";
export { OpenRouterProvider } from "./openrouter-provider.js";
export { ChatGPTDiscoveryError, FileCredentialStore, OpenAILogin, pkceChallenge } from "./openai-login.js";
export { readRoundTrip } from "./diagnostic.js";
export { ScriptedProvider } from "./scripted-provider.js";
export type { ChatGPTSessionStatus, CredentialStore, Credentials } from "./openai-login.js";
export type { InternalRequest, StreamEvent, ModelCapability, StreamProvider } from "./internal-types.js";
