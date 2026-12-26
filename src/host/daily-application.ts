import { selectRoute, taskCapabilities, type Candidate, type CatalogModel } from "../core/routing.js";
import type { ResumeInput, TurnInput, TurnOutcome } from "../core/coding-turn.js";
import { OllamaProvider } from "../providers/ollama-provider.js";
import { LlamaServerProvider } from "../providers/llama-server-provider.js";
import { OpenAILogin } from "../providers/openai-login.js";
import { ScriptedProvider } from "../providers/scripted-provider.js";
import { createCodingApplication, providerPolicy, type Profile } from "./coding-application.js";
import { openDailyConfig, type ProfileKind } from "./daily-config.js";
import { inspector, type Observation, type KnowledgeState } from "../core/knowledge.js";
import { Workspace } from "./workspace.js";
import { accessSync, constants } from "node:fs";

export type Metrics = {
  startupRequests: number; discoveryRequests: number; routingInferenceCalls: number; turnInferenceCalls: number;
  headersMs: number[]; firstOutputMs: number[]; ollamaLoadMs: number[];
};
export const metrics: Metrics = { startupRequests: 0, discoveryRequests: 0, routingInferenceCalls: 0, turnInferenceCalls: 0,
  headersMs: [], firstOutputMs: [], ollamaLoadMs: [] };
type Provider = OllamaProvider | LlamaServerProvider | OpenAILogin;
type Entry = Candidate & { provider: Provider };

export async function openDailyApplication(workspace: string, directory: string, initialProfile?: ProfileKind) {
  const state = await openDailyConfig(directory, workspace);
  if (initialProfile) await state.bind(initialProfile);
  const kind = initialProfile ?? state.binding;
  return {
    kind, file: state.file,
    async bind(kind: ProfileKind) {
      await state.bind(kind);
      return client(kind);
    },
    client: kind ? client(kind) : undefined,
  };

  function client(kind: ProfileKind) {
    const profile: Profile = kind === "work" ? { kind, ...state.config.profiles?.work }
      : { kind, ...state.config.profiles?.personal };
    let app: ReturnType<typeof createCodingApplication> | undefined;
    let addonHost: Promise<import("./addons.js").Addons> | undefined;
    let openedAddons: import("./addons.js").Addons | undefined;
    const addons = () => addonHost ??= import("./addons.js").then(({ Addons }) =>
      openedAddons = new Addons(state.directory, kind, workspace, profile.grants,
        profile.commands ?? (kind === "work" ? "restricted" : "personal"),
        kind === "personal" ? state.config.profiles?.personal?.addonExecutables : undefined));
    let populated: ReturnType<typeof entries> | undefined;
    const getApp = () => app ??= addons().then((addons) => createCodingApplication({
      workspace, profile, addons, database: state.database, provider: new ScriptedProvider([]),
    }));
    const catalog = () => populated ??= entries();
    const configured = state.config.models;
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
      pin, tools, configured: kind === "personal" && !!hostId,
      cloud: profile.kind === "personal" && !!profile.allowRemoteInference && !!hostId,
    }, session ? observations.get(session) : undefined, session ? inferences.get(session) : undefined);
    const hostId = state.config.profiles?.personal?.openAIHostId;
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
    const openai = hostId && profile.kind === "personal" && profile.allowRemoteInference
      ? new OpenAILogin(undefined, hostId, (input, init) =>
        String(input).startsWith("https://auth.openai.com/") ? fetch(input, { ...init, redirect: "error" }) : transport(input, init))
      : undefined;
    let discoveredOpenAI: CatalogModel[] = [];

    function updateDiscovery(models: { id: string }[]) {
      const known = new Set(configured.filter((model) => model.runtime === "openai").map((model) => model.model));
      const keys = new Set(configured.map((model) => model.key));
      discoveredOpenAI = [];
      for (const { id } of models) {
        const key = `openai-${id}`.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 48);
        if (known.has(id) || keys.has(key)) continue;
        keys.add(key);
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
        if (model.runtime === "openai" && (profile.kind !== "personal" || !profile.allowRemoteInference || !hostId)) {
          unavailable.set(model.key, profile.kind !== "personal" || !profile.allowRemoteInference
            ? "profile disallows cloud" : "configure an eligible OpenAI login host ID");
          continue;
        }
         const provider = model.runtime === "ollama" ? new OllamaProvider({
          baseUrl: model.endpoint, contextTokens: model.contextTokens, onLoadMs: (ms) => metrics.ollamaLoadMs.push(ms),
        }, transport) : model.runtime === "llama-server"
           ? new LlamaServerProvider({ baseUrl: model.endpoint }, transport) : openai!;
        const { target, decision } = providerPolicy(provider, profile);
        if (decision === "deny") { unavailable.set(model.key, "destination denied by profile"); continue; }
        byKey.set(model.key, { model, provider, destination: String(target.destination), backend: provider.id, remote: decision === "pending" });
      }
      return { byKey, unavailable };
    }

    function checkAvailability(signal: AbortSignal) {
      const probes = new Map<string, Promise<Awaited<ReturnType<Provider["discover"]>>>>();
      return async (entry: Entry) => {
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
          if (entry.model.digest && (!("digest" in model) || entry.model.digest.replace(/^sha256:/, "") !== model.digest?.replace(/^sha256:/, ""))) {
            return "model digest changed; retest capabilities";
          }
          return undefined;
        } catch { return "endpoint unavailable"; }
      };
    }
    const selection = (entry: Entry, session?: string, pin?: string, reason?: string) =>
      ({ provider: entry.provider, budget: entry.model, reason, inspector: inspection(session, pin) });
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
        const codes = ["cancelled", "time_budget", "provider_denied", "context_budget", "tool_catalog_changed",
          "model_output_budget", "tool_call_budget", "tool_argument_budget", "unresolved_tool_failures",
          "repeated_tool_failure", "model_round_budget", "empty_response", "truncated", "incomplete",
          "invalid_stream", "provider_error", "journal_error", "turn_error"];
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
      inspection,
      file: state.file,
      addons,
      get runnerStarts() { return openedAddons?.runnerStarts ?? 0; },
      listSessions: async () => (await getApp()).listSessions(),
      historyPage: async (id: string, before?: number) => (await getApp()).readHistoryPage(id, before),
      output: async (id: string, ref: string) => (await getApp()).readOutput(id, ref),
      toolOutput: async (id: string, turnId: string, callId: string) => (await getApp()).readToolOutput(id, turnId, callId),
      async models(signal: AbortSignal) {
        if (openai && profile.kind === "personal" && profile.allowRemoteInference) {
          const discovered = await openai.discover((input, init) => fetch(input, { ...init, signal, redirect: "error" }))
            .catch((error) => { if (signal.aborted) throw error; return []; });
          updateDiscovery(discovered);
        }
        const { byKey, unavailable } = catalog();
        const probe = checkAvailability(signal);
        const catalogue = [...configured, ...discoveredOpenAI];
        return Promise.all(catalogue.map(async (model) => {
          const entry = byKey.get(model.key);
          return { model, reason: entry ? await probe(entry) : unavailable.get(model.key) ?? "unconfigured" };
        }));
      },
      async login(signal?: AbortSignal) {
        if (!openai || profile.kind !== "personal" || !profile.allowRemoteInference) {
          throw new Error("ChatGPT login is available only for the personal profile with cloud inference enabled.");
        }
        const granted = await openai.login(signal);
        if (!granted) throw new Error("ChatGPT plan access was not granted. Enable plan usage and try again.");
        signal?.throwIfAborted();
        const models = await openai.discover((input, init) => fetch(input, { ...init, signal, redirect: "error" }));
        signal?.throwIfAborted();
        updateDiscovery(models);
        return models;
      },
      async logout() { await openai?.logout(); discoveredOpenAI = []; populated = undefined; },
      async run(input: Omit<TurnInput, "model" | "sessionId">, id: string | undefined, pin: string | undefined,
        signal: AbortSignal, routed: (info: RouteInfo) => void) {
        const application = await getApp();
        const history = id ? await application.routingHistory(id) : { events: [], active: false, previous: undefined };
        if (history.active) throw new Error("Resume the active turn with /resume before sending a follow-up.");
        const previous = history.previous;
        const { byKey, unavailable } = catalog();
        if (pin && !byKey.has(pin)) throw new Error(`Pinned model ${pin}: ${unavailable.get(pin) ?? "not configured"}. Use /models.`);
        const required = taskCapabilities(input.instruction, previous ? taskCapabilities(previous.instruction) : []);
        const availability = checkAvailability(signal);
        const { item, remaining, reason, rejected } = await selectRoute({ candidates: [...byKey.values()], pin, previous, required,
          signal, availability,
          remaining: (item) => application.contextRemaining({
            ...input, sessionId: id ?? "new", model: item.model.model,
          }, history.events, selection(item, id, pin)) });
        const session = id ?? await application.createSession();
        signal.throwIfAborted();
        routed({ session, model: item.model.key, modelId: item.model.model, provider: item.backend, reason, remaining });
        const turn = measured({ budget: state.config.turnBudget, ...input, model: item.model.model, sessionId: session, signal },
          item, reason, remaining, rejected.length);
        return turn.record(await application.runRoutedTurn(turn.hooks, selection(item, session, pin, reason)));
      },
      async resume(input: ResumeInput, routed: (info: RouteInfo) => void) {
        const application = await getApp();
        const history = await application.routingHistory(input.sessionId);
        const start = history.events.findLast(({ type }) => type === "start")?.data;
        if (!history.active || !start || !("provider" in start)) throw new Error("No unfinished turn in this session.");
        const entry = [...catalog().byKey.values()].find((item) => item.backend === start.provider &&
          item.model.model === start.model && (start.destination === undefined || item.destination === start.destination));
        if (!entry) throw new Error("Restore the original eligible backend and model in config before resuming.");
        const signal = input.signal ?? new AbortController().signal;
        const unavailable = await checkAvailability(signal)(entry);
        signal.throwIfAborted();
        if (unavailable) throw new Error(`Cannot resume ${entry.model.key}: ${unavailable}`);
        routed({ session: input.sessionId, model: entry.model.key, modelId: entry.model.model,
          provider: entry.backend, reason: "Resume · original backend (not rerouted)." });
        const turn = measured(input, entry, "Resume · original backend");
        return turn.record(await application.resumeTurn(turn.hooks, selection(entry, input.sessionId)));
      },
      async close() { (await app)?.close(); },
    };
  }
}
export type RouteInfo = { session: string; model: string; modelId: string; provider: string; reason: string; remaining?: number };
export type DailyClient = NonNullable<Awaited<ReturnType<typeof openDailyApplication>>["client"]>;
