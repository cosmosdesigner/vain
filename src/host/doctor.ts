import { LlamaServerProvider } from "../providers/llama-server-provider.js";
import { OllamaProvider } from "../providers/ollama-provider.js";
import { SplashProvider } from "../providers/splash-provider.js";
import { localLoginStatus } from "../providers/openai-login.js";
import { isProfile, openDailyConfig } from "./daily-config.js";
import { Workspace } from "./workspace.js";
import { prepareCommand } from "./workspace-command.js";

export async function doctor(workspace: string, directory: string, requestedProfile: string | undefined) {
  if (requestedProfile !== undefined && !isProfile(requestedProfile)) throw new Error("Use --profile personal or work");
  const sqlite = await import("node:sqlite").then(({ DatabaseSync }) => typeof DatabaseSync === "function", () => false);
  const runtime = { node: process.version, platform: process.platform, arch: process.arch, sqlite,
    supported: Number(process.versions.node.split(".")[0]) >= 24 && sqlite };
  // Never emit paths, config errors or untrusted strings from provider responses.
  const state = await openDailyConfig(directory, workspace, { readOnly: true }).catch(() => undefined);
  if (!state) return { runtime, config: "invalid-or-unreadable" };
  if (requestedProfile && state.binding && requestedProfile !== state.binding) {
    return { runtime, config: "profile-conflict" };
  }
  const profile = requestedProfile ?? state.binding ?? "local";
  const config = profile === "local" ? undefined : state.config.profiles?.[profile];
  const login = !config?.allowRemoteInference ? "disabled-by-profile"
    : !config.openAIHostId ? "host-not-configured"
    : (await localLoginStatus()) ?? "no-local-record";
  const commandMode = config?.commands ?? (profile === "personal" ? "personal" : "restricted");
  const detect = async () => {
    if (process.platform !== "darwin") return "unsupported";
    try {
      const result = await prepareCommand(new Workspace(workspace), "restricted", { command: "/usr/bin/true", args: [] })
        .execute(AbortSignal.timeout(1800), () => {});
      return result.ok ? "probe-passed" : "unavailable";
    } catch { return "unavailable"; }
  };
  const probeLocal = async (provider: OllamaProvider | LlamaServerProvider | SplashProvider) => {
    if (!["127.0.0.1", "[::1]"].includes(provider.baseUrl.hostname)) return;
    return provider.discover((input) => fetch(input, { method: "GET", signal: AbortSignal.timeout(1800), redirect: "error" }))
      .then((models) => ({ models }), () => ({ models: undefined }));
  };
  const providers = new Map<string, NonNullable<ReturnType<typeof probeLocal>>>();
  const local = (provider: OllamaProvider | LlamaServerProvider | SplashProvider) => {
    const url = provider.baseUrl;
    const key = `${provider.id}:${url.origin}`;
    if (!providers.has(key)) providers.set(key, probeLocal(provider));
    return providers.get(key)!;
  };
  const catalogue = state.config.models;
  const [restricted, models, defaultEndpoints] = await Promise.all([
    detect(),
    Promise.all(catalogue.map(async (model, index) => {
      const metadata = { configEntry: index + 1, provider: model.runtime, contextTokens: model.contextTokens,
        reserveTokens: model.reserveTokens, configuredTested: model.tested };
      if (model.runtime === "openai") return { ...metadata, status: login, endpoint: "not-probed" };
      // OpenRouter is remote and keyed: never probe and never emit the API key.
      if (model.runtime === "openrouter") return { ...metadata,
        status: config?.openRouterApiKey ? "configured" : "missing-api-key", endpoint: "not-probed" };
      const provider = model.runtime === "ollama" ? new OllamaProvider({ baseUrl: model.endpoint })
        : model.runtime === "splash" ? new SplashProvider({ baseUrl: model.endpoint })
        : new LlamaServerProvider({ baseUrl: model.endpoint });
      const response = await local(provider);
      if (!response) return { ...metadata, status: "remote-not-probed" };
      const endpoint = provider.baseUrl.origin; // Validated config and numeric loopback only.
      if (!response.models) return { ...metadata, endpoint, status: "endpoint-unavailable" };
      const served = response.models.find(({ id }) => id === model.model);
      if (!served) return { ...metadata, endpoint, status: "model-not-served" };
      const digest = "digest" in served && typeof served.digest === "string" ? served.digest : "";
      const normalize = (value: string) => value.replace(/^sha256:/, "");
      return { ...metadata, endpoint, status: model.digest && normalize(model.digest) !== normalize(digest)
        ? "digest-mismatch" : "model-served" };
    })),
    Promise.all([new OllamaProvider(), new LlamaServerProvider(), new SplashProvider()].map(async (provider) => {
      const served = (await local(provider))?.models;
      return { provider: provider.id, endpoint: provider.baseUrl.origin,
        status: served ? "reachable" : "unavailable",
        ...(provider instanceof OllamaProvider && served ? {
          installedLocalModels: served.filter((model) => "localArtifact" in model && model.localArtifact).length,
        } : {}) };
    })),
  ]);
  return { runtime, config: state.configPresent ? "valid" : "absent", profile,
    login, commands: { mode: commandMode, restricted }, defaultEndpoints, models };
}
