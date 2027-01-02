import { inferDailyMode, modelEvidenceLevel, routeAvailabilityMessage, RouteSelectionError, selectRoute, taskCapabilities,
  type Candidate, type CatalogModel, type ModelEvidenceLevel, type RouteAvailabilityFailure, type RouteRejection } from "../core/routing.js";
import { providerFailureKind, providerSwitchSuggestion, type ProviderFailureKind } from "../core/provider-retry.js";
import { continuationObjective, continuationParent } from "../core/continuation.js";
import { ToolError, type ResumeInput, type TurnInput, type TurnOutcome } from "../core/coding-turn.js";
import { OllamaProvider } from "../providers/ollama-provider.js";
import { LlamaServerProvider } from "../providers/llama-server-provider.js";
import { OpenRouterProvider } from "../providers/openrouter-provider.js";
import { SplashProvider } from "../providers/splash-provider.js";
import { ChatGPTDiscoveryError, OpenAILogin } from "../providers/openai-login.js";
import { ScriptedProvider } from "../providers/scripted-provider.js";
import { createCodingApplication, providerPolicy, type HostTurnInput, type Profile } from "./coding-application.js";
import { openDailyConfig, type ChatGPTSettings, type ProfileKind } from "./daily-config.js";
import { McpHost } from "./mcp.js";
import { inspector, type Observation, type KnowledgeState } from "../core/knowledge.js";
import { Workspace } from "./workspace.js";
import { commandPlatform, restrictedCandidate, windowsRunnerAvailable } from "./native-platform.js";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { discoverSkills, type Skill } from "./skills.js";
import type { DailyMode } from "../sdk/index.js";
import { validateCapability } from "../sdk/policy.js";
import { isDailyMode, storedDailyBinding } from "./daily-mode.js";
import type { SessionSettings } from "./sqlite-session-store.js";
import { workspaceReferences } from "./workspace-references.js";
import type { OrchestrationControls, OrchestrationInput } from "./orchestration-contract.js";

export type Metrics = {
  startupRequests: number; discoveryRequests: number; routingInferenceCalls: number; turnInferenceCalls: number;
  headersMs: number[]; firstOutputMs: number[]; ollamaLoadMs: number[];
};
export const metrics: Metrics = { startupRequests: 0, discoveryRequests: 0, routingInferenceCalls: 0, turnInferenceCalls: 0,
  headersMs: [], firstOutputMs: [], ollamaLoadMs: [] };
type Provider = OllamaProvider | LlamaServerProvider | SplashProvider | OpenRouterProvider | OpenAILogin;
type Entry = Candidate & { provider: Provider };
type ModelOption = { model: CatalogModel; evidenceLevel: ModelEvidenceLevel; displayName?: string; reason?: string;
  select?: () => void; configureChat?: (contextTokens: number) => Promise<void>;
  setFunctionTools?: (enable: boolean, signal: AbortSignal) => Promise<void> };
type DailyTurnOutcome = TurnOutcome & { routeSuggestion?: string };
const localModelContext = 8192;
function discoveryFailure(error: unknown): RouteAvailabilityFailure {
  if (error instanceof ChatGPTDiscoveryError) {
    switch (error.code) {
      case "chatgpt_signed_out": return "chatgpt-signed-out";
      case "chatgpt_expired": return "chatgpt-expired";
      case "chatgpt_account_changed": return "chatgpt-account-changed";
      case "chatgpt_plan_incompatible": return "chatgpt-plan-incompatible";
      case "chatgpt_credential_unavailable": return "chatgpt-credential-unavailable";
    }
  }
  return providerFailureKind(error) === "rate-limit" ? "rate-limit" : "endpoint-unavailable";
}

function routeIdentity({ backend, destination, model }: Entry) {
  return JSON.stringify([backend, destination, model.key, model.model, model.digest,
    model.contextTokens, model.reserveTokens, model.think]);
}

const defaultAllowedCommands = ["git", "ls", "find", "pwd", "cat", "grep", "head", "tail", "wc", "sort", "uniq", "diff"];

export async function openDailyApplication(workspace: string, directory: string, initialProfile?: ProfileKind) {
  const state = await openDailyConfig(directory, workspace);
  if (initialProfile) await state.bind(initialProfile);
  const kind = initialProfile ?? state.binding ?? "local";
  return {
    kind, file: state.file,
    async bind(kind: ProfileKind) {
      await state.bind(kind);
      return client(kind);
    },
    client: client(kind),
  };

  function client(kind: Profile["kind"]) {
    const config = kind === "local" ? undefined : state.config.profiles?.[kind];
    const { openAIHostId: hostId, allowRemoteInference, openRouterApiKey } = config ?? {};
    const profile: Profile = kind === "local" ? { kind, commands: "restricted" }
      : kind === "work" ? { kind, ...state.config.profiles?.work }
      : { kind, ...(state.config.profiles?.personal ?? {}), allowedCommands: state.config.profiles?.personal?.allowedCommands ?? defaultAllowedCommands };
    let app: ReturnType<typeof createCodingApplication> | undefined;
    let addonHost: Promise<import("./addons.js").Addons> | undefined;
    let openedAddons: import("./addons.js").Addons | undefined;
    const addons = async () => {
      if (kind === "local") throw new Error("Add-ons require an explicit profile. Use /profile personal or /profile work.");
      return addonHost ??= import("./addons.js").then(({ Addons }) =>
        openedAddons = new Addons(state.directory, kind, workspace, profile.grants,
          profile.commands ?? (kind === "work" ? "restricted" : "personal"),
          kind === "personal" ? state.config.profiles?.personal?.addonExecutables : undefined));
    };
    // MCP servers are reviewed host config (config.json). Tools exist only in code mode of
    // a bound profile; local mode and every other daily mode expose none. A missing or
    // empty `mcp` section is not an error: it just exposes no tools.
    let mcpHost: McpHost | undefined;
    const mcp = () => mcpHost ??= new McpHost(kind === "local" ? [] : state.config.mcp?.servers ?? [], workspace);
    // Skills are plain context text, so unlike add-ons they work in every profile kind.
    let skillsHost: Promise<Skill[]> | undefined;
    const skills = () => skillsHost ??= discoverSkills(join(state.directory, "skills"), join(workspace, ".vain", "skills"));
    let populated: ReturnType<typeof entries> | undefined;
    const getApp = () => app ??= (kind === "local" ? Promise.resolve(undefined) : addons()).then((addons) => createCodingApplication({
      workspace, profile, addons, mcp: mcp(), database: state.database, provider: new ScriptedProvider([]),
    }));
    const catalog = () => populated ??= entries();
    let configured = state.config.models;
    let localTrial: CatalogModel | undefined;
    const assertBinding = () => kind === "local" ? state.assertUnbound() : undefined;
    const authorizeRead = (path: string, sessionId = "") => {
      if (profile.grants && validateCapability({ sessionId, turnId: "", capabilityType: "read", pathPattern: path },
        profile.grants) !== "allow") throw new ToolError("capability_denied", "This profile does not allow reading the workspace path.");
    };
    const observations = new Map<string, Observation>();
    const inferences = new Map<string, Observation>();
    const lastRouteFailure = new Map<string, { route: string; turnId: string; failure: ProviderFailureKind }>();
    const observedProtocol = new Set<string>();
    const tools: KnowledgeState["tools"] = () => {
      const mode = profile.commands ?? (kind === "work" ? "restricted" : "personal");
      const builtins = new Workspace(workspace).tools(mode).map(({ definition }) => {
        const id = definition.name;
        if (profile.grants && !profile.grants.capabilities.some((grant) => grant.type === definition.capabilityType)) {
          return { id, access: "blocked" as const, reason: "profile" };
        }
        if (id === "run") {
          if (mode === "disabled" || (mode === "personal" && !commandPlatform().personal)) {
            return { id, access: "blocked" as const, reason: "disabled" };
          }
          if (mode === "personal" && commandPlatform().backend === "appcontainer" && !windowsRunnerAvailable()) {
            return { id, access: "blocked" as const, reason: "sandbox_unavailable" };
          }
          if (mode === "restricted" && !restrictedCandidate()) {
            return { id, access: "blocked" as const, reason: "sandbox_unavailable" };
          }
        }
        return { id, access: id === "run" || (definition.capabilityType === "write" && profile.approveWrites)
          ? "approval" as const : "scoped" as const, reason: "workspace_policy" };
      });
      return [...builtins, ...(openedAddons?.tools() ?? []).map(({ definition }) =>
        ({ id: definition.name, access: "conditional" as const, reason: "addon_grants" }))];
    };
    const inspection = (session?: string, pin?: string) => inspector({
      pin, tools, configured: !!hostId, cloud: !!openai,
    }, session ? observations.get(session) : undefined, session ? inferences.get(session) : undefined);
    const transport: typeof fetch = async (input, init) => {
      const inference = init?.method === "POST";
      const started = performance.now();
      if (inference) metrics.turnInferenceCalls++;
      else metrics.discoveryRequests++;
      const response = await fetch(input, { ...init, redirect: "error" });
      if (inference) metrics.headersMs.push(performance.now() - started);
      return response;
    };
    // Share login and refresh across all models, without counting OAuth as inference.
    const openai = hostId && allowRemoteInference
      ? new OpenAILogin(undefined, hostId, (input, init) =>
        String(input).startsWith("https://auth.openai.com/") ? fetch(input, { ...init, redirect: "error" }) : transport(input, init))
      : undefined;
    // Discovery shares the profile API key; per-model providers are built in entries().
    const openrouter = openRouterApiKey && allowRemoteInference
      ? new OpenRouterProvider({ apiKey: openRouterApiKey }, transport)
      : undefined;
    let discoveredOpenAI: CatalogModel[] = [];
    let chatGPTDiscovery: string | undefined;
    let discoveredOpenRouter: CatalogModel[] = [];
    let openRouterDiscovery: string | undefined;

    const displayNames = new Map<string, string>();
    function updateDiscovery(models: { id: string; name?: string }[]) {
      displayNames.clear();
      for (const { id, name } of models) if (name) displayNames.set(id, name);
      chatGPTDiscovery = models.length ? undefined : "No models returned by the connected ChatGPT account.";
      const known = new Set(configured.filter((model) => model.runtime === "openai").map((model) => model.model));
      const keys = new Set(configured.map((model) => model.key));
      discoveredOpenAI = [];
      for (const { id } of models) {
        if (id.length > 256 || /[\x00-\x1f\x7f-\x9f]/.test(id) || !id.trim()) continue;
        const key = `openai-${createHash("sha256").update(id).digest("hex").slice(0, 24)}`;
        if (known.has(id) || keys.has(key)) continue;
        keys.add(key);
        known.add(id);
        // Account visibility is not evidence of tool support or context capacity.
        discoveredOpenAI.push({ key, runtime: "openai", model: id, contextTokens: 0,
          reserveTokens: 0, tested: [], evidence: "Account discovery only" });
      }
      populated = undefined;
    }

    function updateOpenRouterDiscovery(models: { id: string; name?: string }[]) {
      for (const { id, name } of models) if (name) displayNames.set(id, name);
      openRouterDiscovery = models.length ? undefined : "No models returned by the OpenRouter account.";
      const known = new Set(configured.filter((model) => model.runtime === "openrouter").map((model) => model.model));
      const keys = new Set(configured.map((model) => model.key));
      discoveredOpenRouter = [];
      for (const { id } of models) {
        if (id.length > 256 || /[\x00-\x1f\x7f-\x9f]/.test(id) || !id.trim()) continue;
        const key = `openrouter-${createHash("sha256").update(id).digest("hex").slice(0, 24)}`;
        if (known.has(id) || keys.has(key)) continue;
        keys.add(key);
        known.add(id);
        // Account visibility is not evidence of context capacity; tools are user-enabled at add time.
        discoveredOpenRouter.push({ key, runtime: "openrouter", model: id, contextTokens: 0,
          reserveTokens: 0, tested: [], evidence: "Account discovery only" });
      }
      populated = undefined;
    }

    function entries() {
      const byKey = new Map<string, Entry>(), unavailable = new Map<string, string>();
      for (const model of [...configured, ...discoveredOpenAI, ...discoveredOpenRouter]) {
        if (discoveredOpenAI.includes(model) || discoveredOpenRouter.includes(model)) {
          unavailable.set(model.key, "configure context and tested capabilities in config.json");
          continue;
        }
        if (model.runtime === "openai" && !openai) {
          unavailable.set(model.key, !allowRemoteInference
            ? "profile disallows cloud" : "configure an eligible OpenAI login host ID");
          continue;
        }
        if (model.runtime === "openrouter" && !openRouterApiKey) {
          unavailable.set(model.key, "configure an OpenRouter API key in the active profile");
          continue;
        }
         const provider = model.runtime === "ollama" ? new OllamaProvider({
          baseUrl: model.endpoint, contextTokens: model.contextTokens, think: model.think, onLoadMs: (ms) => metrics.ollamaLoadMs.push(ms),
        }, transport) : model.runtime === "llama-server"
          ? new LlamaServerProvider({ baseUrl: model.endpoint }, transport)
          : model.runtime === "splash"
            ? new SplashProvider({ baseUrl: model.endpoint }, transport)
            : model.runtime === "openrouter"
              ? new OpenRouterProvider({ apiKey: openRouterApiKey, baseUrl: model.endpoint, model: model.model }, transport)
              : openai!;
        if (provider instanceof OpenAILogin) provider.requireToolVerification(model.model, !!model.functionTools);
        const { target, decision } = providerPolicy(provider, profile);
        if (decision === "deny") { unavailable.set(model.key, "destination denied by profile"); continue; }
        byKey.set(model.key, { model, provider, destination: String(target.destination), backend: provider.id, remote: decision === "pending" });
      }
      if (localTrial) {
        const provider = new OllamaProvider({ contextTokens: localTrial.contextTokens }, transport);
        byKey.set(localTrial.key, { model: localTrial, provider, backend: provider.id,
          destination: provider.baseUrl.origin, remote: false, trial: true });
      }
      return { byKey, unavailable };
    }

    function checkAvailability(signal: AbortSignal, requireOllamaArtifact = false) {
      const probes = new Map<string, Promise<Awaited<ReturnType<Provider["discover"]>>>>();
      return async (entry: Entry): Promise<RouteAvailabilityFailure | undefined> => {
        signal.throwIfAborted();
        try {
          const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(1800)]);
          if (entry.model.functionTools && entry.provider instanceof OpenAILogin &&
              !await entry.provider.hasToolVerification(entry.model.model, probeSignal)) {
            return "function-verification-required";
          }
          const key = `${entry.backend}:${entry.destination}`;
          if (!probes.has(key)) {
            // Routing discovery is metadata only; even an expired session must not cause a token POST.
            const metadata: typeof fetch = (input, init) => {
              probeSignal.throwIfAborted();
              if (init?.method !== undefined && init.method !== "GET") {
                metrics.routingInferenceCalls++;
                throw new Error("Routing discovery accepts GET metadata only");
              }
              metrics.discoveryRequests++;
              return fetch(input, { ...init, signal: probeSignal, redirect: "error" });
            };
            const provider = entry.provider;
            probes.set(key, provider instanceof OpenAILogin
              ? provider.discover(metadata, true, probeSignal, false) : provider.discover(metadata));
          }
          const models = await probes.get(key)!;
          signal.throwIfAborted();
          const model = models.find(({ id }) => id === entry.model.model);
          if (!model) return entry.model.runtime === "openai" ? "login-or-model-ineligible" : "model-not-served";
          if ((kind === "local" || requireOllamaArtifact) && entry.model.runtime === "ollama" &&
              (!("localArtifact" in model) || !model.localArtifact)) return "local-artifact-required";
          if (entry.model.digest && (!("digest" in model) || entry.model.digest.replace(/^sha256:/i, "").toLowerCase() !==
              model.digest?.replace(/^sha256:/i, "").toLowerCase())) {
            return "digest-changed";
          }
          return undefined;
        } catch (error) {
          signal.throwIfAborted();
          return discoveryFailure(error);
        }
      };
    }
    const selection = (entry: Entry, session?: string, pin?: string, reason?: string) =>
      ({ provider: entry.provider, budget: entry.model, reason, chatOnly: entry.model.chatOnly,
         inspector: entry.model.chatOnly ? undefined : inspection(session, pin) });
    const orchestrationHost = () => import("./coding-orchestration.js").then(({ codingOrchestration }) =>
      codingOrchestration(state.directory, workspace, kind, state.config.turnBudget));
    const orchestrationRouteIdentity = (entry: Entry) => createHash("sha256")
      .update(JSON.stringify([routeIdentity(entry), entry.provider instanceof OpenAILogin ? hostId : undefined])).digest("hex");
    // Task validation or a live, account-bound function-tool check is required; discovery alone is not evidence.
    const orchestrationProtocol = (entry: Entry, pin?: string) => !entry.trial && !entry.model.chatOnly &&
      ((modelEvidenceLevel(entry.model) === "task-validated" && entry.model.tested.includes("read")) ||
        (entry.model.key === pin && entry.provider instanceof OpenAILogin && entry.model.functionTools === true &&
          modelEvidenceLevel(entry.model) === "protocol-compatible"));
    const orchestrationRoute = (entry: Entry, mode: DailyMode, localOnly: boolean) => ({
      binding: { mode, localOnly, route: orchestrationRouteIdentity(entry) },
      candidate: { id: entry.model.key, model: entry.model.model, provider: entry.backend, destination: entry.destination,
        remote: entry.remote, available: true, protocolCompatible: true,
        contextWindow: entry.model.contextTokens, capabilities: entry.model.tested.filter(capability => capability === "read") },
    });
    function inspectReferences(text: string, session?: string) {
      const { objective, paths } = workspaceReferences(text);
      if (paths.length) {
        const work = new Workspace(workspace);
        for (const path of paths) authorizeRead(work.fileTarget(path), session);
      }
      return objective;
    }
    const measured = <T extends { sessionId: string; onEvent?: TurnInput["onEvent"] }>(
      input: T, entry: Entry, rule: string, remaining?: number, skipped?: number) => {
      let round: number | undefined;
      const start = performance.now(), observedAt = new Date().toISOString();
      const tools = new Set<string>();
      let requested = false;
      const hooks: T = { ...input, onEvent(event: Parameters<NonNullable<TurnInput["onEvent"]>>[0]) {
        if (event.type === "tool-call" && event.data && "toolName" in event.data) tools.add(event.data.toolName);
        if (event.type === "model-round") requested = true;
        if (event.type === "model-round") round = performance.now();
        if (round !== undefined && (event.type === "delta" || event.type === "tool-call")) {
          metrics.firstOutputMs.push(performance.now() - round);
          round = undefined;
        }
        input.onEvent?.(event);
      } };
       return { hooks, record(outcome: TurnOutcome): DailyTurnOutcome {
        const codes = ["cancelled", "time_budget", "active_time_budget", "provider_idle_timeout", "stagnant_inspection",
          "provider_denied", "context_budget", "tool_catalog_changed",
          "model_output_budget", "tool_call_budget", "tool_argument_budget", "unresolved_tool_failures",
          "repeated_tool_failure", "model_round_budget", "empty_response", "truncated", "incomplete",
            "invalid_stream", "provider_error", "ollama_request_rejected", "ollama_http_error", "journal_error", "turn_error",
            "provider_unavailable", "provider_connection_failure", "provider_http_error", "rate_limit", "chatgpt_signed_out",
            "chatgpt_expired", "chatgpt_account_changed", "chatgpt_plan_incompatible", "chatgpt_credential_unavailable"];
        const observation: Observation = {
          observedAt, durationMs: Math.round(performance.now() - start), status: outcome.status,
          code: outcome.status === "completed" ? undefined : codes.includes(outcome.reason) ? outcome.reason : "unclassified",
          model: requested ? entry.model.model : undefined, provider: requested ? entry.backend : undefined,
          rule, skipped, limit: entry.model.contextTokens, reserve: entry.model.reserveTokens, remaining,
          tools: [...tools], usage: outcome.usage,
        };
         observations.set(input.sessionId, observation);
         if (requested) inferences.set(input.sessionId, observation);
         const route = routeIdentity(entry);
         if (requested && outcome.status === "completed") observedProtocol.add(route);
         const failure = requested && (outcome.status === "failed" || outcome.status === "blocked")
           ? providerFailureKind(outcome.reason) : undefined;
         const previous = lastRouteFailure.get(input.sessionId);
         if (failure) lastRouteFailure.set(input.sessionId, { route, turnId: outcome.turnId, failure });
         else lastRouteFailure.delete(input.sessionId);
         const routeSuggestion = failure && previous?.route === route && previous.turnId !== outcome.turnId
           ? providerSwitchSuggestion([previous.failure, failure]) : undefined;
         return routeSuggestion ? { ...outcome, routeSuggestion } : outcome;
      } };
    };
    return {
      kind,
      get chatGPTDiscovery() { return chatGPTDiscovery; },
      get openRouterDiscovery() { return openRouterDiscovery; },
      chatGPTSettings: { allowRemoteInference: !!allowRemoteInference, openAIHostId: hostId,
        ...(openRouterApiKey ? { openRouterApiKey } : {}) },
      async saveChatGPTSettings(settings: ChatGPTSettings) {
        if (kind === "local") throw new Error("Choose a profile with /profile before configuring ChatGPT.");
        const updated = await state.saveChatGPTSettings(kind, settings);
        Object.assign(state.config, updated);
        return client(kind);
      },
      get allowedCommands() { return profile.allowedCommands; },
      async saveAllowedCommands(commands: readonly string[]) {
        if (kind === "local") throw new Error("Choose a profile with /profile before permitting commands.");
        const updated = await state.saveAllowedCommands(kind, [...commands]);
        Object.assign(state.config, updated);
        return client(kind);
      },
       inspection,
       file: state.file,
       async readPreview(path: string, startLine: number) {
         await assertBinding();
         if (!path || path.length > 1024 || !Number.isSafeInteger(startLine) || startLine < 1) {
           throw new Error("Use a workspace-relative file path and a positive starting line.");
         }
         try {
           const work = new Workspace(workspace);
           authorizeRead(work.fileTarget(path));
           return work.read(path, startLine);
         }
         catch (error) {
           if (error instanceof ToolError) throw error;
           throw new Error("Could not read the workspace file.");
         }
        },
       async scripts(cwd = ".") {
         await assertBinding();
         const work = new Workspace(workspace);
         authorizeRead(work.scriptTarget(cwd).filename);
         return work.scripts(cwd);
       },
       addons,
      mcp,
       skills,
       async orchestration(id: string) {
         if (!id.startsWith("orchestration-")) return undefined;
         await assertBinding();
         return (await orchestrationHost()).status(id);
       },
       async orchestrate(input: OrchestrationInput, id: string | undefined, pin: string | undefined,
         routed: (info: RouteInfo) => void) {
         const { signal } = input;
         await assertBinding();
         const objective = inspectReferences(input.objective, id);
         if (input.mode !== undefined && !isDailyMode(input.mode)) throw new Error("Invalid daily mode.");
         const inferred = input.mode ?? inferDailyMode(objective);
         const mode = inferred === "ambiguous" ? "ask" : inferred;
         const localOnly = inferred === "ambiguous";
         const { byKey, unavailable } = catalog();
         if (pin && !byKey.has(pin)) throw new Error(`Pinned model ${pin}: ${unavailable.get(pin) ?? "not configured"}. Use /models.`);
         const application = await getApp();
         if (id && (await application.routingHistory(id)).active) throw new Error("Resume the active turn before orchestrating.");
          const { item, remaining, reason, rejections, rejectedCount } = await selectRoute({
            candidates: [...byKey.values()].filter(item => orchestrationProtocol(item, pin)),
            pin, required: ["read"], signal, localOnly: localOnly || kind === "local", availability: checkAvailability(signal, true),
           remaining: item => application.contextRemaining({
             instruction: input.objective, model: item.model.model, sessionId: "new", mode: "plan",
           }, [], selection(item)),
         });
         const host = await orchestrationHost();
         await assertBinding();
         signal.throwIfAborted();
         const session = await application.createOrchestrationSession();
         const route = orchestrationRoute(item, mode, localOnly);
         return application.runOrchestration(session, item.model.model, selection(item), "plan", (services) => {
            signal.throwIfAborted();
            routed({ session, model: item.model.key, modelId: item.model.model, provider: item.backend,
              remaining, mode, rejections, rejectedCount,
              reason: `Experimental orchestration · separate session · read-only workspace access. ${
                localOnly ? "Ambiguous request · Ask, local only. " : ""}${reason}` });
           return host.drive(session, route, services, input, { objective: input.objective }, assertBinding);
         });
       },
       async resumeOrchestration(id: string, controls: OrchestrationControls, routed: (info: RouteInfo) => void, clarification?: string) {
         if (!id.startsWith("orchestration-")) throw new Error("Choose an orchestration session first.");
         await assertBinding();
         if (clarification !== undefined) inspectReferences(clarification, id);
         const host = await orchestrationHost();
         const binding = await host.binding(id);
         const item = binding && [...catalog().byKey.values()].find(entry => orchestrationRouteIdentity(entry) === binding.route);
          if (!binding || !item || !orchestrationProtocol(item, item.model.key) || (binding.localOnly && item.remote)) {
           throw new Error("Restore the original eligible backend and model before resuming the orchestration.");
         }
         const unavailable = await checkAvailability(controls.signal, true)(item);
          if (unavailable) throw new Error(`Cannot resume ${item.model.key}: ${routeAvailabilityMessage(unavailable)}`);
         const application = await getApp();
         await assertBinding();
         controls.signal.throwIfAborted();
         const route = orchestrationRoute(item, binding.mode, binding.localOnly);
         return application.runOrchestration(id, item.model.model, selection(item), "plan", async (services) => {
           if ((await application.routingHistory(id)).active) throw new Error("Resume the active coding turn first.");
           controls.signal.throwIfAborted();
           routed({ session: id, model: item.model.key, modelId: item.model.model, provider: item.backend,
             mode: binding.mode, reason: "Resume orchestration · original backend (not rerouted)." });
           return host.drive(id, route, services, controls, { clarification }, assertBinding);
         });
       },
       get runnerStarts() { return openedAddons?.runnerStarts ?? 0; },
      listSessions: async () => (await getApp()).listSessions(),
      readSessionSettings: async (id: string) => (await getApp()).readSessionSettings(id),
      saveSessionSettings: async (id: string, settings: SessionSettings) => (await getApp()).saveSessionSettings(id, settings),
      historyPage: async (id: string, before?: number) => (await getApp()).readHistoryPage(id, before),
      async forkSession(id: string, throughTurnId?: string): Promise<string> {
        if (id.startsWith("orchestration-")) throw new Error("Cannot fork an orchestration session.");
        await assertBinding();
        const application = await getApp();
        await assertBinding();
        return application.forkSession(id, throughTurnId);
      },
      output: async (id: string, ref: string) => (await getApp()).readOutput(id, ref),
      toolOutput: async (id: string, turnId: string, callId: string) => (await getApp()).readToolOutput(id, turnId, callId),
       async models(signal: AbortSignal): Promise<ModelOption[]> {
         await assertBinding();
        if (openai) {
           try {
              const discoverySignal = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
              updateDiscovery(await openai.discover(transport, true, discoverySignal));
           } catch (error) {
             signal.throwIfAborted();
             updateDiscovery([]);
              const failure = discoveryFailure(error);
              chatGPTDiscovery = failure === "endpoint-unavailable" && error instanceof ChatGPTDiscoveryError
                ? "Could not discover ChatGPT models (request failed or invalid model catalogue)."
                : routeAvailabilityMessage(failure);
           }
        }
        if (openrouter) {
          try {
            const discoverySignal = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
            updateOpenRouterDiscovery(await openrouter.discover((input, init) =>
              fetch(input, { ...init, signal: discoverySignal, redirect: "error" })));
          } catch (error) {
            signal.throwIfAborted();
            updateOpenRouterDiscovery([]);
             openRouterDiscovery = `Could not discover OpenRouter models: ${routeAvailabilityMessage(discoveryFailure(error))}.`;
          }
        }
        const { byKey, unavailable } = catalog();
        const probe = checkAvailability(signal);
          const known: ModelOption[] = await Promise.all(configured.map(async (model) => {
           const entry = byKey.get(model.key);
            const setFunctionTools = kind !== "local" && openai && hostId && model.runtime === "openai" && (model.chatOnly || model.functionTools)
              ? async (enable: boolean, signal: AbortSignal) => {
                if (enable) {
                   const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
                   await openai.verifyTools(model.model, probeSignal);
                   if (!await openai.hasToolVerification(model.model, probeSignal)) throw new Error("ChatGPT account changed during validation.");
                }
                signal.throwIfAborted();
                const next = await state.setChatGPTModelMode(kind, hostId, model, enable);
                configured = state.config.models = next.models;
                populated = undefined;
              } : undefined;
              const failure = entry ? await probe(entry) : undefined;
              const reason = entry ? failure && routeAvailabilityMessage(failure) : unavailable.get(model.key) ?? "unconfigured";
             return { model, displayName: model.runtime === "openai" || model.runtime === "openrouter" ? displayNames.get(model.model) : undefined,
               evidenceLevel: model.functionTools && reason ? "discovered"
                 : modelEvidenceLevel(model, !reason && !!entry && observedProtocol.has(routeIdentity(entry))),
               reason, setFunctionTools };
          }));
           signal.throwIfAborted();
           if (kind !== "local") return [...known, ...discoveredOpenAI.map((model) => ({
             model, evidenceLevel: modelEvidenceLevel(model), displayName: displayNames.get(model.model), async configureChat(contextTokens: number) {
              const next = await state.saveChatGPTModel(kind, { ...model, contextTokens, reserveTokens: 1024,
                chatOnly: true, evidence: "Account discovery; user-set context budget; no tool capabilities tested" });
              configured = next.models;
              state.config.models = next.models;
              populated = undefined;
              discoveredOpenAI = discoveredOpenAI.filter(({ key }) => !configured.some((entry) => entry.key === key));
            },
          })), ...discoveredOpenRouter.map((model) => ({
            model, evidenceLevel: modelEvidenceLevel(model), displayName: displayNames.get(model.model), async configureChat(contextTokens: number) {
              const next = await state.saveOpenRouterModel(kind, { ...model, contextTokens, reserveTokens: 1024,
                functionTools: true, evidence: "Account discovery; user-set context budget; function tools enabled" });
              configured = next.models;
              state.config.models = next.models;
              populated = undefined;
              discoveredOpenRouter = discoveredOpenRouter.filter(({ key }) => !configured.some((entry) => entry.key === key));
            },
          }))];
         const list = await new OllamaProvider().discover((input) => {
           metrics.discoveryRequests++;
           return fetch(input, { method: "GET", signal: AbortSignal.any([signal, AbortSignal.timeout(1800)]), redirect: "error" });
         }).catch(() => undefined);
         signal.throwIfAborted();
         const options = new Map<string, ModelOption>();
         for (const item of (list ?? []).filter(({ localArtifact }) => localArtifact).slice(0, 40)) {
           if (configured.some((model) => model.runtime === "ollama" && model.model === item.id &&
               (!model.endpoint || new URL(model.endpoint).origin === "http://127.0.0.1:11434"))) continue;
           const identity = createHash("sha256").update(JSON.stringify([item.id, item.digest])).digest("hex").slice(0, 24);
           let key = `local-${identity}`;
           for (let suffix = 1; (byKey.has(key) && localTrial?.key !== key) || unavailable.has(key); suffix++) {
             key = `local-${identity}-${suffix}`;
           }
           const model: CatalogModel = { key, runtime: "ollama", model: item.id, digest: item.digest,
             contextTokens: localModelContext, reserveTokens: 1024, tested: [], evidence: "Installed locally; not evaluated" };
            const previousTrial = byKey.get(key);
            options.set(key, { model, evidenceLevel: modelEvidenceLevel(model, !!previousTrial && observedProtocol.has(routeIdentity(previousTrial))),
              select() { localTrial = model; populated = undefined; } });
         }
         if (!known.length && !options.size) {
           throw new Error(list ? "No installed local Ollama model found. Install one in Ollama, then reopen /models."
             : "Ollama is unavailable at 127.0.0.1:11434. Start Ollama, then reopen /models.");
         }
         return [...known, ...options.values()];
      },
       async login(signal?: AbortSignal) {
        if (!openai) {
          throw new Error("ChatGPT login requires allowRemoteInference and openAIHostId in the active profile.");
        }
          openai.clearToolVerification();
          observedProtocol.clear();
          lastRouteFailure.clear();
         const granted = await openai.login(signal);
        if (!granted) throw new Error("ChatGPT plan access was not granted. Enable plan usage and try again.");
        signal?.throwIfAborted();
          const discoverySignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(8000)]);
          const models = await openai.discover(transport, true, discoverySignal);
        signal?.throwIfAborted();
        updateDiscovery(models);
        return models;
      },
        async openRouterModels(signal?: AbortSignal) {
          if (!openrouter) {
            throw new Error("OpenRouter discovery requires allowRemoteInference and an OpenRouter API key in the active profile.");
          }
          const discoverySignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(8000)]);
          const models = await openrouter.discover((input, init) =>
            fetch(input, { ...init, signal: discoverySignal, redirect: "error" }));
          signal?.throwIfAborted();
          updateOpenRouterDiscovery(models);
          return models;
        },
        async logout() {
          openai?.clearToolVerification();
          await openai?.logout();
          observedProtocol.clear();
          lastRouteFailure.clear();
          discoveredOpenAI = [];
          populated = undefined;
        },
         async run(input: Omit<HostTurnInput, "model" | "sessionId" | "modeLocalOnly">, id: string | undefined, pin: string | undefined,
         signal: AbortSignal, routed: (info: RouteInfo) => void, continuing = false) {
         await assertBinding();
        const application = await getApp();
         const history = id ? await application.routingHistory(id) : { events: [], active: false, previous: undefined };
         const parent = continuing ? continuationParent(history.events) : undefined;
         if (continuing && !parent) throw new Error("No partial turn to continue.");
         if (history.active) throw new Error("Resume the active turn with /resume before sending a follow-up.");
         const { paths, objective } = workspaceReferences(input.instruction);
         if (paths.length) {
           const work = new Workspace(workspace);
           for (const path of paths) authorizeRead(work.fileTarget(path), id);
         }
         if (input.mode !== undefined && !isDailyMode(input.mode)) throw new Error("Invalid daily mode.");
          const originalMode = parent ? storedDailyBinding(history.events, parent) : undefined;
          const inferred = originalMode?.mode ?? input.mode ?? inferDailyMode(objective);
         if (parent && input.mode !== undefined && input.mode !== inferred) throw new Error("Continuation must use the original mode.");
           // An ambiguous new turn permits only the explicitly reported, read-only local Ask path.
           const mode = inferred === "ambiguous" ? "ask" : inferred;
          const modeLocalOnly = inferred === "ambiguous" || originalMode?.modeLocalOnly ? true as const : undefined;
         const previous = history.previous;
         const { byKey, unavailable } = catalog();
         if (pin && !byKey.has(pin)) throw new Error(`Pinned model ${pin}: ${unavailable.get(pin) ?? "not configured"}. Use /models.`);
          if (modeLocalOnly && pin && byKey.get(pin)?.remote) {
            throw new RouteSelectionError("Ambiguous request with a remote pin. Choose an explicit /mode or select a local model.",
              [{ key: pin, code: "local-only" }], 1);
         }
          const required = mode !== "code" ? ["read" as const] : parent ? taskCapabilities(continuationObjective(history.events, parent)) :
            taskCapabilities(objective, previous ? taskCapabilities(previous.instruction) : []);
         const availability = checkAvailability(signal);
          const { item, remaining, reason: routeReason, rejections, rejectedCount } = await selectRoute({
              candidates: [...byKey.values()].map(item =>
               observedProtocol.has(routeIdentity(item)) ? { ...item, protocolCompatible: true as const } : item), pin, previous, required,
            signal, localOnly: !!modeLocalOnly || kind === "local", availability,
           remaining: (item) => application.contextRemaining({
             ...input, mode, sessionId: id ?? "new", model: item.model.model,
           }, history.events, selection(item, id, pin)) });
           const reason = modeLocalOnly ? `${originalMode?.modeLocalOnly ? "Original binding" : "Ambiguous request"} · Ask, local only. ${routeReason}` :
           `${mode[0].toUpperCase()}${mode.slice(1)} · ${routeReason}`;
         const session = id ?? await application.createSession();
         signal.throwIfAborted();
         await assertBinding();
          routed({ session, model: item.model.key, modelId: item.model.model, provider: item.backend, reason, remaining, mode,
            rejections, rejectedCount });
          const turn = measured({ budget: state.config.turnBudget, ...input, mode, modeLocalOnly, model: item.model.model, sessionId: session, signal },
           item, reason, remaining, rejectedCount);
         const selected = selection(item, session, pin, reason);
         return turn.record(parent ? await application.continueTurn(turn.hooks, selected, parent)
           : await application.runRoutedTurn(turn.hooks, selected));
      },
       async resume(input: ResumeInput, routed: (info: RouteInfo) => void) {
         await assertBinding();
        const application = await getApp();
        const history = await application.routingHistory(input.sessionId);
         const started = history.events.findLast(({ type }) => type === "start");
          const start = started?.data;
          if (!history.active || !started?.turnId || !start || !("provider" in start)) throw new Error("No unfinished turn in this session.");
          const { mode, modeLocalOnly } = storedDailyBinding(history.events, started.turnId);
        const entry = [...catalog().byKey.values()].find((item) => item.backend === start.provider &&
          item.model.model === start.model && (start.destination === undefined || item.destination === start.destination));
         if (!entry) throw new Error("Restore the original eligible backend and model in config before resuming.");
         if (modeLocalOnly && entry.remote) throw new Error("Restore the original local backend before resuming.");
        const signal = input.signal ?? new AbortController().signal;
         const unavailable = await checkAvailability(signal)(entry);
         signal.throwIfAborted();
         await assertBinding();
         if (unavailable) throw new Error(`Cannot resume ${entry.model.key}: ${routeAvailabilityMessage(unavailable)}`);
         routed({ session: input.sessionId, turnId: started.turnId, model: entry.model.key, modelId: entry.model.model,
           provider: entry.backend, reason: "Resume · original backend (not rerouted).", mode });
        const turn = measured(input, entry, "Resume · original backend");
        return turn.record(await application.resumeTurn(turn.hooks, selection(entry, input.sessionId)));
      },
      async close() {
        try { (await app)?.close(); }
        finally { await mcpHost?.close(); }
      },
    };
  }
}
export type RouteInfo = { session: string; turnId?: string; model: string; modelId: string; provider: string; reason: string;
  remaining?: number; mode?: DailyMode; rejections?: readonly RouteRejection[]; rejectedCount?: number };
export type DailyClient = NonNullable<Awaited<ReturnType<typeof openDailyApplication>>["client"]>;
