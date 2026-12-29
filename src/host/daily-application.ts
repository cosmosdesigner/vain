import { selectRoute, taskCapabilities, type Candidate, type CatalogModel } from "../core/routing.js";
import { continuationObjective, continuationParent } from "../core/continuation.js";
import { ToolError, type ResumeInput, type TurnInput, type TurnOutcome } from "../core/coding-turn.js";
import { OllamaProvider } from "../providers/ollama-provider.js";
import { LlamaServerProvider } from "../providers/llama-server-provider.js";
import { SplashProvider } from "../providers/splash-provider.js";
import { ChatGPTDiscoveryError, OpenAILogin } from "../providers/openai-login.js";
import { ScriptedProvider } from "../providers/scripted-provider.js";
import { createCodingApplication, providerPolicy, type Profile } from "./coding-application.js";
import { openDailyConfig, type ChatGPTSettings, type ProfileKind } from "./daily-config.js";
import { inspector, type Observation, type KnowledgeState } from "../core/knowledge.js";
import { Workspace } from "./workspace.js";
import { accessSync, constants } from "node:fs";
import { createHash } from "node:crypto";

export type Metrics = {
  startupRequests: number; discoveryRequests: number; routingInferenceCalls: number; turnInferenceCalls: number;
  headersMs: number[]; firstOutputMs: number[]; ollamaLoadMs: number[];
};
export const metrics: Metrics = { startupRequests: 0, discoveryRequests: 0, routingInferenceCalls: 0, turnInferenceCalls: 0,
  headersMs: [], firstOutputMs: [], ollamaLoadMs: [] };
type Provider = OllamaProvider | LlamaServerProvider | SplashProvider | OpenAILogin;
type Entry = Candidate & { provider: Provider };
type ModelOption = { model: CatalogModel; displayName?: string; reason?: string; select?: () => void; configureChat?: (contextTokens: number) => Promise<void>;
  setFunctionTools?: (enable: boolean, signal: AbortSignal) => Promise<void> };
const localModelContext = 8192;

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
    const { openAIHostId: hostId, allowRemoteInference } = config ?? {};
    const profile: Profile = kind === "local" ? { kind, commands: "restricted" }
      : kind === "work" ? { kind, ...state.config.profiles?.work }
      : { kind, ...state.config.profiles?.personal };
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
    let populated: ReturnType<typeof entries> | undefined;
    const getApp = () => app ??= (kind === "local" ? Promise.resolve(undefined) : addons()).then((addons) => createCodingApplication({
      workspace, profile, addons, database: state.database, provider: new ScriptedProvider([]),
    }));
    const catalog = () => populated ??= entries();
    let configured = state.config.models;
    let localTrial: CatalogModel | undefined;
    const assertBinding = () => kind === "local" ? state.assertUnbound() : undefined;
    const observations = new Map<string, Observation>();
    const inferences = new Map<string, Observation>();
    const tools: KnowledgeState["tools"] = () => {
      const mode = profile.commands ?? (kind === "work" ? "restricted" : "personal");
      const builtins = new Workspace(workspace).tools(mode).map(({ definition }) => {
        const id = definition.name;
        if (profile.grants && !profile.grants.capabilities.some((grant) => grant.type === definition.capabilityType)) {
          return { id, access: "blocked" as const, reason: "profile" };
        }
        if (id === "run") {
          if (mode === "disabled" || process.platform === "win32") return { id, access: "blocked" as const, reason: "disabled" };
          if (mode === "restricted") {
            try {
              if (process.platform !== "darwin") throw new Error();
              accessSync("/usr/bin/sandbox-exec", constants.X_OK);
            } catch { return { id, access: "blocked" as const, reason: "sandbox_unavailable" }; }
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
    let discoveredOpenAI: CatalogModel[] = [];
    let chatGPTDiscovery: string | undefined;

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

    function entries() {
      const byKey = new Map<string, Entry>(), unavailable = new Map<string, string>();
      for (const model of [...configured, ...discoveredOpenAI]) {
        if (discoveredOpenAI.includes(model)) {
          unavailable.set(model.key, "configure context and tested capabilities in config.json");
          continue;
        }
        if (model.runtime === "openai" && !openai) {
          unavailable.set(model.key, !allowRemoteInference
            ? "profile disallows cloud" : "configure an eligible OpenAI login host ID");
          continue;
        }
         const provider = model.runtime === "ollama" ? new OllamaProvider({
          baseUrl: model.endpoint, contextTokens: model.contextTokens, think: model.think, onLoadMs: (ms) => metrics.ollamaLoadMs.push(ms),
        }, transport) : model.runtime === "llama-server"
          ? new LlamaServerProvider({ baseUrl: model.endpoint }, transport)
          : model.runtime === "splash"
            ? new SplashProvider({ baseUrl: model.endpoint }, transport)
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

    function checkAvailability(signal: AbortSignal) {
      const probes = new Map<string, Promise<Awaited<ReturnType<Provider["discover"]>>>>();
      return async (entry: Entry) => {
        if (entry.model.functionTools && entry.provider instanceof OpenAILogin) {
          if (!await entry.provider.hasToolVerification(entry.model.model).catch(() => false)) {
            return "validate function tools for the connected account in /models";
          }
        }
        const key = `${entry.backend}:${entry.destination}`;
        if (!probes.has(key)) {
          const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(1800)]);
          // Use a transport for metadata only. No prompts, inference or redirects.
          probes.set(key, entry.provider.discover((input, init) => {
            probeSignal.throwIfAborted();
            if (init?.method !== undefined && init.method !== "GET") {
              metrics.routingInferenceCalls++;
              throw new Error("Routing discovery accepts GET metadata only");
            }
            metrics.discoveryRequests++;
            return fetch(input, { ...init, signal: probeSignal, redirect: "error" });
          }));
        }
        try {
          const models = await probes.get(key)!;
          const model = models.find(({ id }) => id === entry.model.model);
          if (!model) return entry.model.runtime === "openai" ? "login required or model not eligible" : "model not installed/served";
          if (kind === "local" && entry.model.runtime === "ollama" &&
              (!("localArtifact" in model) || !model.localArtifact)) return "Ollama did not report an installed local artifact";
          if (entry.model.digest && (!("digest" in model) || entry.model.digest.replace(/^sha256:/i, "").toLowerCase() !==
              model.digest?.replace(/^sha256:/i, "").toLowerCase())) {
            return "model digest changed; retest capabilities";
          }
          return undefined;
        } catch { return "endpoint unavailable"; }
      };
    }
    const selection = (entry: Entry, session?: string, pin?: string, reason?: string) =>
      ({ provider: entry.provider, budget: entry.model, reason, chatOnly: entry.model.chatOnly,
        inspector: entry.model.chatOnly ? undefined : inspection(session, pin) });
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
      return { hooks, record(outcome: TurnOutcome) {
        const codes = ["cancelled", "time_budget", "active_time_budget", "provider_idle_timeout", "stagnant_inspection",
          "provider_denied", "context_budget", "tool_catalog_changed",
          "model_output_budget", "tool_call_budget", "tool_argument_budget", "unresolved_tool_failures",
          "repeated_tool_failure", "model_round_budget", "empty_response", "truncated", "incomplete",
           "invalid_stream", "provider_error", "ollama_request_rejected", "ollama_http_error", "journal_error", "turn_error"];
        const observation: Observation = {
          observedAt, durationMs: Math.round(performance.now() - start), status: outcome.status,
          code: outcome.status === "completed" ? undefined : codes.includes(outcome.reason) ? outcome.reason : "unclassified",
          model: requested ? entry.model.model : undefined, provider: requested ? entry.backend : undefined,
          rule, skipped, limit: entry.model.contextTokens, reserve: entry.model.reserveTokens, remaining,
          tools: [...tools], usage: outcome.usage,
        };
        observations.set(input.sessionId, observation);
        if (requested) inferences.set(input.sessionId, observation);
        return outcome;
      } };
    };
    return {
      kind,
      get chatGPTDiscovery() { return chatGPTDiscovery; },
      chatGPTSettings: { allowRemoteInference: !!allowRemoteInference, openAIHostId: hostId },
      async saveChatGPTSettings(settings: ChatGPTSettings) {
        if (kind === "local") throw new Error("Choose a profile with /profile before configuring ChatGPT.");
        const updated = await state.saveChatGPTSettings(kind, settings);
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
         try { return new Workspace(workspace).read(path, startLine); }
         catch (error) {
           if (error instanceof ToolError) throw error;
           throw new Error("Could not read the workspace file.");
         }
       },
      addons,
      get runnerStarts() { return openedAddons?.runnerStarts ?? 0; },
      listSessions: async () => (await getApp()).listSessions(),
      historyPage: async (id: string, before?: number) => (await getApp()).readHistoryPage(id, before),
      output: async (id: string, ref: string) => (await getApp()).readOutput(id, ref),
      toolOutput: async (id: string, turnId: string, callId: string) => (await getApp()).readToolOutput(id, turnId, callId),
       async models(signal: AbortSignal): Promise<ModelOption[]> {
         await assertBinding();
        if (openai) {
           try {
             updateDiscovery(await openai.discover((input, init) => fetch(input, { ...init,
               signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), redirect: "error" }), true));
           } catch (error) {
             signal.throwIfAborted();
             updateDiscovery([]);
             chatGPTDiscovery = error instanceof ChatGPTDiscoveryError ? error.message : "Could not discover ChatGPT models.";
           }
        }
        const { byKey, unavailable } = catalog();
        const probe = checkAvailability(signal);
          const known: ModelOption[] = await Promise.all(configured.map(async (model) => {
           const entry = byKey.get(model.key);
            const setFunctionTools = kind !== "local" && openai && hostId && (model.chatOnly || model.functionTools)
              ? async (enable: boolean, signal: AbortSignal) => {
                if (enable) {
                  await openai.verifyTools(model.model, AbortSignal.any([signal, AbortSignal.timeout(45_000)]));
                  if (!await openai.hasToolVerification(model.model)) throw new Error("ChatGPT account changed during validation.");
                }
                signal.throwIfAborted();
                const next = await state.setChatGPTModelMode(kind, hostId, model, enable);
                configured = state.config.models = next.models;
                populated = undefined;
              } : undefined;
            return { model, displayName: model.runtime === "openai" ? displayNames.get(model.model) : undefined,
              reason: entry ? await probe(entry) : unavailable.get(model.key) ?? "unconfigured", setFunctionTools };
         }));
          if (kind !== "local") return [...known, ...discoveredOpenAI.map((model) => ({
            model, displayName: displayNames.get(model.model), async configureChat(contextTokens: number) {
              const next = await state.saveChatGPTModel(kind, { ...model, contextTokens, reserveTokens: 1024,
                chatOnly: true, evidence: "Account discovery; user-set context budget; no tool capabilities tested" });
              configured = next.models;
              state.config.models = next.models;
              populated = undefined;
              discoveredOpenAI = discoveredOpenAI.filter(({ key }) => !configured.some((entry) => entry.key === key));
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
           options.set(key, { model, select() { localTrial = model; populated = undefined; } });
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
         const granted = await openai.login(signal);
        if (!granted) throw new Error("ChatGPT plan access was not granted. Enable plan usage and try again.");
        signal?.throwIfAborted();
         const models = await openai.discover((input, init) => fetch(input, { ...init,
           signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(8000)]), redirect: "error" }), true);
        signal?.throwIfAborted();
        updateDiscovery(models);
        return models;
      },
       async logout() { openai?.clearToolVerification(); await openai?.logout(); discoveredOpenAI = []; populated = undefined; },
       async run(input: Omit<TurnInput, "model" | "sessionId">, id: string | undefined, pin: string | undefined,
         signal: AbortSignal, routed: (info: RouteInfo) => void, continuing = false) {
         await assertBinding();
        const application = await getApp();
         const history = id ? await application.routingHistory(id) : { events: [], active: false, previous: undefined };
         const parent = continuing ? continuationParent(history.events) : undefined;
        if (history.active) throw new Error("Resume the active turn with /resume before sending a follow-up.");
        const previous = history.previous;
        const { byKey, unavailable } = catalog();
        if (pin && !byKey.has(pin)) throw new Error(`Pinned model ${pin}: ${unavailable.get(pin) ?? "not configured"}. Use /models.`);
         const required = parent ? taskCapabilities(continuationObjective(history.events, parent)) :
           taskCapabilities(input.instruction, previous ? taskCapabilities(previous.instruction) : []);
        const availability = checkAvailability(signal);
        const { item, remaining, reason, rejected } = await selectRoute({ candidates: [...byKey.values()], pin, previous, required,
          signal, availability,
          remaining: (item) => application.contextRemaining({
            ...input, sessionId: id ?? "new", model: item.model.model,
          }, history.events, selection(item, id, pin)) });
         const session = id ?? await application.createSession();
         signal.throwIfAborted();
         await assertBinding();
        routed({ session, model: item.model.key, modelId: item.model.model, provider: item.backend, reason, remaining });
        const turn = measured({ budget: state.config.turnBudget, ...input, model: item.model.model, sessionId: session, signal },
          item, reason, remaining, rejected.length);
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
         if (!history.active || !started || !start || !("provider" in start)) throw new Error("No unfinished turn in this session.");
        const entry = [...catalog().byKey.values()].find((item) => item.backend === start.provider &&
          item.model.model === start.model && (start.destination === undefined || item.destination === start.destination));
        if (!entry) throw new Error("Restore the original eligible backend and model in config before resuming.");
        const signal = input.signal ?? new AbortController().signal;
         const unavailable = await checkAvailability(signal)(entry);
         signal.throwIfAborted();
         await assertBinding();
        if (unavailable) throw new Error(`Cannot resume ${entry.model.key}: ${unavailable}`);
         routed({ session: input.sessionId, turnId: started.turnId, model: entry.model.key, modelId: entry.model.model,
          provider: entry.backend, reason: "Resume · original backend (not rerouted)." });
        const turn = measured(input, entry, "Resume · original backend");
        return turn.record(await application.resumeTurn(turn.hooks, selection(entry, input.sessionId)));
      },
      async close() { (await app)?.close(); },
    };
  }
}
export type RouteInfo = { session: string; turnId?: string; model: string; modelId: string; provider: string; reason: string; remaining?: number };
export type DailyClient = NonNullable<Awaited<ReturnType<typeof openDailyApplication>>["client"]>;
