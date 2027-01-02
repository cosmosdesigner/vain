import { randomUUID } from "node:crypto";
import { continuationEvidence, continuationParent } from "../core/continuation.js";
import { realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { runCodingTurn, type ResumeInput, type TurnInput } from "../core/coding-turn.js";
import { buildContext, checkModelBudget, contextCost, type ModelBudget } from "../core/session-context.js";
import { LlamaServerProvider } from "../providers/llama-server-provider.js";
import { OllamaProvider } from "../providers/ollama-provider.js";
import { OpenRouterProvider } from "../providers/openrouter-provider.js";
import { SplashProvider } from "../providers/splash-provider.js";
import { OpenAILogin } from "../providers/openai-login.js";
import { ScriptedProvider } from "../providers/scripted-provider.js";
import type { StreamProvider } from "../providers/internal-types.js";
import type { DailyMode, Decision, ExtensionPolicy, RunEvent, SessionStore } from "../sdk/index.js";
import { validateCapability } from "../sdk/policy.js";
import { InMemorySessionStore, InMemoryToolRegistry } from "./composition.js";
import { SqliteSessionStore, type SessionSettings } from "./sqlite-session-store.js";
import { Workspace } from "./workspace.js";
import type { CommandMode } from "./workspace-command.js";
import type { Addons } from "./addons.js";
import type { McpHost } from "./mcp.js";
import { inspectionTool } from "../core/questions.js";
import type { Inspector } from "../sdk/inspection.js";
import { isDailyMode, storedDailyBinding, withDailyMode } from "./daily-mode.js";

export type Profile = { grants?: ExtensionPolicy; approveWrites?: boolean; allowedCommands?: readonly string[] } & (
  | { kind: "local"; commands?: "restricted" | "disabled" }
  | { kind: "work"; commands?: "restricted" | "disabled"; allowRemoteInference?: boolean }
  | { kind: "personal"; commands?: CommandMode; allowRemoteInference?: boolean }
);

export function providerPolicy(provider: StreamProvider, profile: Profile): { decision: Decision; target: Record<string, unknown> } {
  if (provider instanceof ScriptedProvider) return { decision: "allow", target: { destination: "in-process" } };
  const url = provider instanceof OllamaProvider || provider instanceof LlamaServerProvider || provider instanceof SplashProvider ||
    provider instanceof OpenRouterProvider ? provider.baseUrl
    : provider instanceof OpenAILogin ? new URL("https://api.openai.com") : undefined;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    return { decision: "deny", target: { destination: "unapproved" } };
  }
  const target = { destination: url.origin };
  if (["127.0.0.1", "[::1]"].includes(url.hostname)) return { decision: "allow", target };
  return { decision: profile.kind !== "local" && profile.allowRemoteInference && url.protocol === "https:"
    ? "pending" : "deny", target };
}

type Selection = { provider: StreamProvider; budget: ModelBudget; reason?: string; inspector?: Inspector; chatOnly?: true };
export type HostTurnInput = TurnInput & { mode?: DailyMode; modeLocalOnly?: true };

function sourceOf(history: readonly RunEvent[]) {
  const started = new Set(history.filter(({ type }) => type === "model-round").map(({ turnId }) => turnId));
  const source = history.findLast(({ type, turnId, data }) => type === "start" &&
    data && "provider" in data && (started.has(turnId) || !data.destination))?.data;
  return source && "provider" in source ? source : undefined;
}

/** Host entry point for clients. Options come from trusted host configuration, never model text. */
export async function createCodingApplication(options: {
  workspace: string;
  profile: Profile;
  provider: StreamProvider;
  store?: SessionStore;
  database?: string;
  modelBudgets?: Readonly<Record<string, ModelBudget>>;
  addons?: Addons;
  mcp?: McpHost;
}) {
  const profile = structuredClone(options.profile);
  const modelBudgets = new Map(Object.entries(structuredClone(options.modelBudgets ?? {})));
  for (const budget of modelBudgets.values()) checkModelBudget(budget);
  const workspace = new Workspace(options.workspace);
  const mode = profile.kind !== "personal"
    ? profile.commands === "disabled" ? "disabled" : "restricted"
    : profile.commands ?? "personal";
  const tools = workspace.tools(mode);
  const registry = new InMemoryToolRegistry();
  await registry.register(tools.map((tool) => tool.definition));
  const byName = new Map(tools.map((tool) => [tool.definition.name, tool]));
  if (options.database && options.store) throw new Error("Specify a database path or a session store, not both");
  let sqlite: SqliteSessionStore | undefined;
  if (options.database) {
    const path = resolve(options.database);
    const canonical = join(realpathSync(dirname(path)), basename(path));
    const location = relative(workspace.root, canonical);
    if (!location || (location !== ".." && !location.startsWith(`..${sep}`))) {
      throw new Error("Keep the session database outside the workspace");
    }
    sqlite = new SqliteSessionStore(canonical, { workspace: workspace.root, profile: profile.kind });
  }
  const store = sqlite ?? options.store ?? new InMemorySessionStore();
  const requireStore = () => {
    if (!sqlite) throw new Error("Configure a session database for durable session operations");
    return sqlite;
  };
  const modelBudget = (model: string) => {
    const budget = modelBudgets.get(model);
    if (budget) return budget;
    if (sqlite) throw new Error(`Configure the effective context budget for model ${JSON.stringify(model)}`);
    return { contextTokens: 32768, reserveTokens: 2048 }; // Legacy, non-durable callers.
  };
  const services = (model: string, selection?: Selection, instruction = "", dailyMode: DailyMode = "code") => {
    if (!isDailyMode(dailyMode)) throw new Error("Invalid daily mode.");
    const inspectionOnly = dailyMode !== "code";
    const inspect = selection?.inspector && inspectionTool(selection.inspector, instruction);
    const provider = selection?.provider ?? options.provider;
    const { target, decision } = providerPolicy(provider, profile);
    return {
      workspace: workspace.root, profile: profile.kind,
      fingerprint: (path: string, sessionId: string, turnId: string) => workspace.fingerprint(path, (filename) => !profile.grants ||
        validateCapability({ sessionId, turnId, capabilityType: "read", pathPattern: filename }, profile.grants) === "allow"),
      store, provider, providerTarget: target, providerDecision: decision,
      prepareInference: decision === "pending" && provider instanceof OpenAILogin
        ? (signal: AbortSignal) => provider.prepareInference(signal) : undefined,
      modelBudget: selection?.budget ?? modelBudget(model),
      route: selection?.reason,
      inspector: selection?.inspector,
      chatOnly: selection?.chatOnly,
       tools: () => selection?.chatOnly ? [] : [...registry.getTools().filter(({ capabilityType }) =>
         !inspectionOnly || capabilityType === "read" || capabilityType === "search").map(({ name }) => byName.get(name)!),
         ...(options.addons?.tools(dailyMode) ?? []),
         ...(options.mcp?.tools(dailyMode) ?? []),
         ...(inspect ? [inspect] : [])],
      decide(request: Parameters<typeof validateCapability>[0]): Decision {
        if (inspectionOnly && (request.capabilityType === "run" || request.capabilityType === "write")) return "deny";
        if (request.capabilityType === "run" && mode === "disabled") return "deny";
        if (request.capabilityType === "run" && request.commandName && profile.allowedCommands?.includes(request.commandName)) return "allow";
        // Add-on effects are checked separately at the broker with the actual path and grant.
        if (request.capabilityType && profile.grants && validateCapability(request, profile.grants) !== "allow") return "deny";
        return request.capabilityType === "run" || (request.capabilityType === "write" && profile.approveWrites)
          ? "pending" : "allow";
      },
    };
  };
  let running = false;
  const exclusive = async <T>(action: () => Promise<T>): Promise<T> => {
    if (running) throw new Error("This workspace application already has an active turn");
    running = true;
    try { return await action(); }
    finally { running = false; }
  };
  const durable = (sessionId: string) => ({
    history: () => requireStore().readHistory(sessionId),
    output: (ref: string) => requireStore().readOutput(sessionId, ref),
    reconcilePatch: workspace.reconcilePatch.bind(workspace),
  });
  const startTurn = (input: HostTurnInput, dailyMode: DailyMode, configured: ReturnType<typeof services> &
    { durable?: NonNullable<Parameters<typeof runCodingTurn>[1]["durable"]> }) => {
    if (input.mode === undefined && !configured.durable?.continuedFrom) return runCodingTurn(input, configured);
    // Keep the journal binding at the host boundary; only this host can select it.
    const scopedStore: SessionStore = {
      appendEvents: (sessionId, turnId, events) => store.appendEvents(sessionId, turnId,
        events.map(event => withDailyMode(event, dailyMode, input.modeLocalOnly))),
      readSession: store.readSession.bind(store),
      listResumable: store.listResumable.bind(store),
    };
    return runCodingTurn({ ...input, onEvent: event => input.onEvent?.(withDailyMode(event, dailyMode, input.modeLocalOnly)) },
      { ...configured, store: scopedStore });
  };
  const begin = (input: HostTurnInput, handoff: boolean | "auto", selection?: Selection, parent?: string) => exclusive(async () => {
    if (input.mode !== undefined && !isDailyMode(input.mode)) throw new Error("Invalid daily mode.");
    if (input.modeLocalOnly !== undefined && (input.modeLocalOnly !== true || input.mode !== "ask")) throw new Error("Invalid local-only mode.");
    if (!sqlite) {
      if (handoff) requireStore();
      const configured = services(input.model, selection, input.instruction, input.mode);
      if (input.modeLocalOnly && configured.providerDecision !== "allow") throw new Error("This turn requires a local backend.");
      return startTurn(input, input.mode ?? "code", configured);
    }
    return sqlite.withWriter(input.sessionId, handoff !== true && !parent, async () => {
      const history = await sqlite.readHistory(input.sessionId);
      const latest = history.at(-1);
      if (latest && latest.type !== "complete") throw new Error("Resume the active turn before starting another");
      if (parent && continuationParent(history) !== parent) throw new Error("The partial turn changed before continuation.");
      const binding = parent ? storedDailyBinding(history, parent) : { mode: input.mode ?? "code", modeLocalOnly: input.modeLocalOnly };
      const dailyMode = binding.mode;
      if (parent && input.mode !== undefined && input.mode !== dailyMode) throw new Error("Continuation must use the original mode.");
      const configured = services(input.model, selection, input.instruction, dailyMode);
      if (binding.modeLocalOnly && configured.providerDecision !== "allow") throw new Error("This turn requires a local backend.");
      const previous = sourceOf(history);
      const changing = previous && (previous.provider !== configured.provider.id || previous.model !== input.model ||
        (previous.destination !== undefined && previous.destination !== configured.providerTarget.destination));
      if (changing && !handoff) throw new Error("Use handoff to transfer context to a different provider or model");
      if (handoff === true && !previous) throw new Error("No source model conversation to hand off");
      return startTurn({ ...input, modeLocalOnly: binding.modeLocalOnly }, dailyMode, { ...configured, durable: { ...durable(input.sessionId),
        continuedFrom: parent,
        previousWork: continuationEvidence(history, parent),
        handoffFrom: (handoff === true || changing) && previous ? { provider: previous.provider, model: previous.model } : undefined,
      } });
    });
  });
  return {
    store,
    async createOrchestrationSession() {
      const sessionId = `orchestration-${randomUUID()}`;
      await requireStore().withWriter(sessionId, true, async () => {});
      return sessionId;
    },
    runOrchestration: <T>(sessionId: string, model: string, selection: Selection, dailyMode: DailyMode,
      action: (configured: ReturnType<typeof services>) => Promise<T>) => exclusive(() =>
        requireStore().withWriter(sessionId, false, () => action(services(model, selection, "", dailyMode)))),
    runTurn: (input: HostTurnInput) => begin(input, false),
    handoff: (input: HostTurnInput) => begin(input, true),
    runRoutedTurn: (input: HostTurnInput, selection: Selection) => begin(input, "auto", selection),
    continueTurn: (input: HostTurnInput, selection: Selection, parent: string) => begin(input, "auto", selection, parent),
    routingHistory: async (id: string) => {
      const events = await requireStore().readHistory(id);
      return { events, previous: sourceOf(events), active: !!events.length && events.at(-1)?.type !== "complete" };
    },
    contextRemaining(input: Pick<HostTurnInput, "sessionId" | "instruction" | "model" | "mode">, history: readonly RunEvent[], selection: Selection) {
      const s = services(input.model, selection, input.instruction, input.mode);
      const previous = sourceOf(history);
      const changing = previous && (previous.provider !== s.provider.id || previous.model !== input.model ||
        (previous.destination !== undefined && previous.destination !== s.providerTarget.destination));
      const context = buildContext(input.model, s.tools().map(({ definition: { name, description, inputSchema } }) =>
        ({ name, description, inputSchema })), [...history, { type: "start", id: "route-preview", turnId: "route-preview",
          sessionId: input.sessionId, data: { instruction: input.instruction, workspace: workspace.root, profile: profile.kind,
            provider: s.provider.id, model: input.model, handoffFrom: changing && previous
             ? { provider: previous.provider, model: previous.model } : undefined } }], s.modelBudget, s.inspector, "", s.chatOnly);
      return context && s.modelBudget.contextTokens - s.modelBudget.reserveTokens - contextCost(context.request);
    },
    async createSession() {
      const sessionId = randomUUID();
      await requireStore().withWriter(sessionId, true, async () => {});
      return sessionId;
    },
    forkSession: (sessionId: string, throughTurnId?: string): Promise<string> =>
      exclusive(() => requireStore().forkSession(sessionId, throughTurnId)),
    listSessions: () => requireStore().listSessions(),
    listResumable: () => requireStore().listResumable(),
    readSessionSettings: (id: string) => requireStore().readSessionSettings(id),
    saveSessionSettings: (id: string, settings: SessionSettings) => requireStore().saveSessionSettings(id, settings),
    readHistory: (sessionId: string) => requireStore().readHistory(sessionId),
    readHistoryPage: (sessionId: string, before?: number) => requireStore().readHistoryPage(sessionId, before),
    readOutput: (sessionId: string, ref: string) => requireStore().readOutput(sessionId, ref),
    readToolOutput: (id: string, turnId: string, callId: string) => requireStore().readToolOutput(id, turnId, callId),
    resumeTurn: (input: ResumeInput, selection?: Selection) => exclusive(async () => {
      const db = requireStore();
      return db.withWriter(input.sessionId, false, async () => {
        const history = await db.readHistory(input.sessionId);
        const latest = history.at(-1);
        if (!latest?.turnId || latest.type === "complete") throw new Error("No active turn to resume");
        const { turnId } = latest;
        const events = history.filter((event) => event.turnId === turnId);
        const start = events.find(({ type }) => type === "start")?.data;
        if (!start || !("instruction" in start) || start.workspace !== workspace.root || start.profile !== profile.kind) {
          throw new Error("Invalid stored turn binding");
        }
        const { mode: dailyMode, modeLocalOnly } = storedDailyBinding(events, turnId);
        const configured = services(start.model, selection, start.instruction, dailyMode);
        if (modeLocalOnly && configured.providerDecision !== "allow") throw new Error("This turn requires a local backend.");
        if (start.provider !== configured.provider.id || (start.destination !== undefined &&
          start.destination !== configured.providerTarget.destination)) {
          throw new Error("Resume using the original provider destination and model");
        }
        return runCodingTurn({ ...input, instruction: start.instruction, model: start.model, budget: start.budget }, {
          ...configured,
           durable: { ...durable(input.sessionId), previousWork: continuationEvidence(history, start.continuedFrom),
             ...(dailyMode !== "code" && { reconcilePatch: () => ({ ok: false, code: "mode_denied" }) }),
             resume: { turnId, events, recoverCommand: dailyMode === "code" ? input.recoverCommand : () => "skip" as const } },
        });
      });
    }),
    close() {
      if (running) throw new Error("Cannot close while a turn is active");
      sqlite?.close();
    },
  };
}
