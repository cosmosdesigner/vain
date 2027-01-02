import type { Approval, RecoveryRequest } from "../core/coding-turn.js";
import type { DailyClient, Metrics, RouteInfo, openDailyApplication } from "../host/daily-application.js";
import type { ChatGPTSettings, ProfileKind } from "../host/daily-config.js";
import { rowDetail, rowTitle, Transcript, workLabel, workLines, type Row } from "./transcript.js";
import { answer, redactDisclosure } from "../core/questions.js";
import { checkLabel } from "../core/work-verification.js";
import { isDailyMode } from "../host/daily-mode.js";
import type { DailyMode } from "../sdk/index.js";
import { fileRequest } from "./file-request.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { applySkills, type Skill } from "../host/skills.js";
import type { OrchestrationSnapshot, OrchestrationControls } from "../host/orchestration-contract.js";
import { orchestrationDetail, statusLabel } from "./orchestration-view.js";
import { activityLabel, sanitizedReport } from "./session-activity.js";

type Configuration = Awaited<ReturnType<typeof openDailyApplication>>;
export type Choice = { label: string; search?: string; choose: () => void | Promise<void> };
export type Sheet = { title: string; choices: Choice[]; older?: () => Promise<void> } |
  { title: string; detail: () => string; back?: () => void; markdown?: boolean; isolated?: boolean } |
  { title: string; prompt: (value: string) => void | Promise<void> };
const errorText = (error: unknown) => error instanceof Error ? error.message : "Unexpected error";

/** Conversational command rendering shared by run approvals and command recovery. */
function describeRun(target: Record<string, unknown>): string {
  const command = typeof target.command === "string" ? target.command : "";
  const args = Array.isArray(target.args) ? target.args.filter((arg): arg is string => typeof arg === "string") : [];
  const cwd = typeof target.cwd === "string" ? target.cwd : "";
  const commandText = [command, ...args].filter(Boolean).join(" ");
  return `"${commandText}"${cwd ? ` in "${cwd}"` : ""}`;
}

/** MCP calls name their logical destination with the reserved `mcp:` commandName prefix. */
function mcpSummary(request: Approval): string {
  const target = request.target ?? {};
  const parts = typeof request.commandName === "string" ? request.commandName.split(":") : [];
  const server = typeof target.server === "string" && target.server ? target.server : parts[1] ?? "";
  const tool = typeof target.tool === "string" && target.tool ? target.tool : parts.slice(2).join(":");
  return `Chamar a ferramenta MCP "${tool}" no servidor "${server}".`;
}

/** Deterministic one-line summary of an approval request; the exact JSON stays in `detail`. */
function approvalSummary(request: Approval): string {
  const target = request.target;
  if (request.preview) {
    const model = typeof target.model === "string" ? target.model : "";
    const destination = typeof target.destination === "string" ? target.destination : "";
    return `Send this request for model "${model}" to "${destination}".`;
  }
  // MCP tool calls are external effects on a named third-party server: show the
  // logical destination explicitly instead of the generic run summary.
  if (typeof request.commandName === "string" && request.commandName.startsWith("mcp:")) return mcpSummary(request);
  switch (request.capabilityType) {
    case "run": return `Run ${describeRun(target)}.`;
    case "write": return `Write "${typeof target.path === "string" ? target.path : ""}".`;
    case "read": return `Read "${typeof target.path === "string" ? target.path : ""}".`;
    case "search": return `Search "${typeof target.path === "string" ? target.path : ""}" for matching content.`;
    default: return `Proceed with this ${request.capabilityType ?? "operation"}?`;
  }
}

export class Conversation {
  private readonly subjects = new Map<string, NonNullable<ReturnType<typeof answer>>["subject"]>();
  transcript = new Transcript();
  client?: DailyClient;
  config?: Configuration;
  metrics?: Metrics;
  providerRequested = false;
  opening?: Promise<void>;
  state = "idle";
  notice = "/help · Ctrl+T models · Ctrl+R sessions";
  feedback = "";
  feedbackTone: "info" | "warning" | "error" = "info";
  operationTurn?: string;
  showFailedOperation = false;
  private activeModel?: string;
  private activeSince?: number;
  private roundSince?: number;
  private activeRound = 0;
  private stagnantRounds = 0;
  // Named skillList: a `skills` field would shadow the public skills() command method.
  private skillList?: Skill[];
  private activeSkills = new Set<string>();
  get timing() { return this.activeSince !== undefined; }
  get activity() {
    if (this.state === "routing") return "Selecting a model…";
    if (!this.activeModel || this.activeSince === undefined) return "";
    const now = performance.now();
    const seconds = (start: number) => `${((now - start) / 1000).toFixed(1)}s`;
    return [this.activeRound ? `Round ${this.activeRound}` : "",
      this.roundSince === undefined ? "" : `${seconds(this.roundSince)} waiting`,
      `${seconds(this.activeSince)} elapsed`, this.provider, this.activeModel,
      this.stagnantRounds >= 2 ? "No new tool evidence" : ""].filter(Boolean).join(" · ");
  }
  queued: string[] = [];
  private queuedModes: (DailyMode | undefined)[] = [];
  mode?: DailyMode;
  activeMode?: DailyMode;
  private unfinished = false;
  paused = false;
  pin?: string;
  pinLabel?: string;
  model?: string;
  provider?: string;
  remaining?: number;
  session?: string;
  before?: number;
  sheet?: Sheet;
  decision?: { title: string; summary: string; detail: string; yes: () => void; no: () => void; trustRoute?: boolean };
  private load?: AbortController;
  private turn?: AbortController;
  private steering: string[] = [];
  private steeringCount = 0;
  private unappliedSteering = 0;
  private codingTurn = false;
  orchestrating = false;
  private orchestration?: OrchestrationSnapshot;
  private running?: Promise<void>;
  private previewing?: Promise<string | undefined>;
  get submissionPending() { return !!(this.turn || this.previewing || (!this.paused && this.queued.length)); }
  private closing?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private exiting = false;
  private binding?: Promise<void>;
  private forking?: Promise<void>;
  private tier: 0 | 1 | 2 = 2;
  private trustedRoute?: string;
  get permissionTier() { return this.tier; }
  private version = 0;
  private listeners = new Set<() => void>();
  constructor(readonly workspace: string, private directory: string, readonly requestedProfile?: ProfileKind, pin?: string) {
    this.pin = pin;
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  snapshot = () => this.version;
  changed = () => {
    this.version++;
    for (const listener of this.listeners) listener();
  };
  private message(text: string, tone: "info" | "warning" | "error" = "info") {
    this.notice = this.feedback = text;
    this.feedbackTone = tone;
    this.changed();
  }
  report(error: unknown) { this.message(errorText(error), "error"); }
  open() {
    return this.opening ??= (async () => {
      try {
        const host = await import("../host/daily-application.js");
        this.metrics = host.metrics;
        this.config = await host.openDailyApplication(this.workspace, this.directory, this.requestedProfile);
        this.client = this.config.client;
        if (this.client.kind === "local") this.message(
          "Local mode · no cloud or sign-in required. Start Ollama with an installed model, then choose it in /models (Ctrl+T).");
        else this.changed();
        this.skillList = await this.client.skills().catch(() => []);
      } catch (error) { this.report(error); }
    })();
  }
  async bind(kind: ProfileKind) {
    await this.open();
    this.canSwitch();
    const config = this.config, current = this.clientRequired();
    if (!config || this.exiting) throw new Error("Cannot change profile now.");
    if (current.kind !== "local") throw new Error(`Workspace already bound to ${current.kind}.`);
    this.dismiss();
    const binding = this.binding = (async () => {
      const next = await config.bind(kind);
      this.tier = 2;
      this.trustedRoute = undefined;
      this.client = next;
      this.mode = this.activeMode = undefined;
      this.unfinished = false;
      this.session = this.pin = this.pinLabel = this.model = this.provider = undefined;
      this.orchestration = undefined;
      this.remaining = this.before = undefined;
      this.paused = false;
      this.subjects.clear();
      this.transcript = new Transcript();
      this.operationTurn = undefined;
      await current.close();
      this.message(`Workspace bound to ${kind} · started a separate conversation.`);
    })();
    try { await binding; }
    finally { this.binding = undefined; }
  }
  async profiles() {
    await this.open();
    this.canSwitch();
    const client = this.clientRequired();
    if (client.kind !== "local") return this.message(`Workspace already bound to ${client.kind}.`);
    this.dismiss();
    this.sheet = { title: "Optional profile · separate sessions from local mode", choices: [
      { label: "Keep local mode · no profile", choose: () => this.dismiss() },
      { label: "Use personal profile", choose: () => this.bind("personal") },
      { label: "Use work profile", choose: () => this.bind("work") },
    ] };
    this.changed();
  }
  private clientRequired() {
    if (!this.client) throw new Error("Fix the configuration and restart Vain.");
    return this.client;
  }
  /** Persist the user's per-session choices; failures never block the conversation. */
  private persistSessionSettings() {
    if (!this.session || !this.client) return;
    const settings = { mode: this.mode, permissionTier: this.tier, pin: this.pin };
    void this.client.saveSessionSettings(this.session, settings).catch(() => {});
  }
  send(text: string) {
    if (this.exiting || this.binding || this.forking || !text.trim() || this.queued.length >= 16) return false;
    this.queuedModes[this.queued.length] = this.mode;
    this.queued.push(text);
    this.changed();
    void this.open().then(() => this.pump());
    return true;
  }
  private pump() {
    if (!this.client || this.turn || this.previewing || this.forking || this.paused || this.exiting || !this.queued.length) return;
    const submitted = this.queued.shift()!;
    const mode = this.queuedModes.shift();
    const secret = redactDisclosure(submitted);
    const text = secret?.work ?? submitted;
    if (secret) {
      this.transcript.rows.push({ id: randomUUID(), kind: "vain", text: secret.refusal });
      this.changed();
      if (!text) { queueMicrotask(() => this.pump()); return; }
    }
    const pin = this.pin;
    const key = this.session ?? "";
    const preview = fileRequest(text);
    if (preview) {
      this.subjects.delete(key);
      void this.previewFile(preview.path, preview.startLine, text, true);
      return;
    }
    const local = answer(text, this.client.inspection(this.session, pin), this.subjects.get(key));
    if (local) {
      this.subjects.set(key, local.subject);
      this.transcript.rows.push({ id: randomUUID(), kind: "you", text: local.subject ? text : "…" },
        { id: randomUUID(), kind: "vain", text: local.text });
      this.changed();
      queueMicrotask(() => this.pump());
      return;
    }
    this.subjects.delete(key);
    let started = false;
    this.run((signal, hooks) => this.clientRequired().run({ instruction: this.withSkills(text), mode, ...hooks, onEvent: (event) => {
      if (event.type === "start") started = true;
      hooks.onEvent(event);
    } }, this.session, pin, signal, (info) => this.routed(info)), () => {
      // Route/availability failures must not silently discard the submitted instruction.
      if (!started) { this.queued.unshift(text); this.queuedModes.unshift(mode); }
    });
  }
  go() { this.paused = false; this.changed(); this.pump(); }
  drop() { this.queued.shift(); this.queuedModes.shift(); this.changed(); }
  modes(mode?: string) {
    const set = (value?: DailyMode) => {
      this.mode = value;
      this.persistSessionSettings();
      this.dismiss();
      this.message(value ? `Mode: ${value} · applies to new submissions, not queued prompts.` :
        "Mode: infer · ambiguous prompts use local Ask.");
    };
    if (isDailyMode(mode)) return set(mode);
    if (mode === "infer") return set();
    if (mode !== undefined) throw new Error("Use /mode ask, plan, code, review or infer.");
    this.dismiss();
    this.sheet = { title: `Turn mode · ${this.mode ?? "infer"}`, choices: [
      { label: "Infer · ambiguous requests use local Ask", choose: () => set() },
      { label: "Ask · inspect and explain", choose: () => set("ask") },
      { label: "Plan · inspect without making changes", choose: () => set("plan") },
      { label: "Code · profile gates still apply", choose: () => set("code") },
      { label: "Review · inspect and report findings", choose: () => set("review") },
    ] };
    this.changed();
  }
  steer(text: string) {
    text = text.trim();
    if (!text || text.length > 1024) throw new Error("Use /steer MESSAGE (up to 1024 characters).");
    if (!this.codingTurn || !this.turn || this.turn.signal.aborted) throw new Error("No active coding turn to steer.");
    if (this.decision) throw new Error("Resolve the pending decision before steering, or interrupt the turn.");
    if (this.steeringCount >= 8) throw new Error("Steering limit reached for this turn.");
    const secret = redactDisclosure(text);
    if (secret && !secret.work) throw new Error(secret.refusal);
    this.steering.push(secret?.work ?? text);
    this.steeringCount++;
    this.unappliedSteering++;
    this.message(`${secret ? `${secret.refusal} ` : ""}Guidance queued for the next model round.`);
  }
  interrupt() {
    if (!this.turn) return false;
    this.paused = true;
    this.state = "interrupting";
    this.turn.abort();
    this.changed();
    return true;
  }
  shutdown() {
    return this.closing ??= (async () => {
      this.exiting = true;
      this.dismiss();
      this.interrupt();
      await this.running;
      await this.opening;
      await this.previewing?.catch(() => {});
      await this.binding?.catch(() => {});
      await this.forking?.catch(() => {});
      await this.client?.close();
      clearTimeout(this.timer);
    })();
  }
  private routed(info: RouteInfo) {
    const created = !this.session && !!info.session;
    this.session = info.session;
    if (info.turnId) this.operationTurn = info.turnId;
    this.model = this.pin === info.model ? this.pinLabel ?? info.model : info.model;
    this.provider = info.provider;
    this.remaining = info.remaining;
    this.activeMode = info.mode;
    this.state = "working";
    this.activeModel = info.modelId;
    this.notice = info.reason;
    this.changed();
    if (created) this.persistSessionSettings();
  }
  private routedOrchestration(info: RouteInfo) {
    if (this.session !== info.session) {
      this.transcript = new Transcript();
      this.before = undefined;
      this.trustedRoute = undefined;
      this.unfinished = false;
    }
    this.routed(info);
  }
  private onEvent: NonNullable<Parameters<DailyClient["resume"]>[0]["onEvent"]> = (event) => {
    if (event.type === "start") this.unfinished = true;
    if (event.type === "complete") this.unfinished = false;
    this.operationTurn = event.turnId;
    if (event.diagnostics) this.stagnantRounds = event.diagnostics.stagnantRounds;
    if (event.type === "model-round" && event.data && "round" in event.data) {
      this.activeRound = event.data.round;
      this.roundSince = performance.now();
    } else if (["delta", "tool-call", "complete"].includes(event.type)) {
      this.roundSince = undefined;
    }
    this.transcript.append(event, performance.now());
    this.timer ??= setTimeout(() => { this.timer = undefined; this.changed(); }, 32);
  };
  private ask<T>(signal: AbortSignal, title: string, summary: string, detail: string, yes: T, no: T, trustRoute = false): Promise<T> {
    return new Promise((resolve) => {
      let answered = false;
      const finish = (answer: T) => {
        if (answered) return;
        answered = true;
        signal.removeEventListener("abort", abort);
        this.decision = undefined;
        if (this.sheet && "detail" in this.sheet && this.sheet.title === title) this.sheet = undefined;
        if (!signal.aborted) this.state = "working";
        this.changed();
        resolve(answer);
      };
      const abort = () => finish(no);
      if (signal.aborted) { resolve(no); return; }
      signal.addEventListener("abort", abort, { once: true });
      this.decision = { title, summary, detail, yes: () => finish(yes), no: () => finish(no), trustRoute };
      this.state = "approval";
      this.showDetail(title, () => summary);
      this.changed();
    });
  }
  async orchestrate(objective?: string) {
    if (this.decision) return this.inspectDecision();
    if (objective !== undefined) {
      await this.open();
      this.canSwitch();
      if (this.exiting) return;
      if (this.unfinished) throw new Error("Resume the active turn before starting an orchestration.");
      const screened = redactDisclosure(objective);
      if (screened && !screened.work) throw new Error(screened.refusal);
      const text = (screened?.work ?? objective).trim();
      if (!text || text.length > 4096) throw new Error("Use /orchestrate OBJECTIVE (up to 4096 characters).");
      this.dismiss();
      const client = this.clientRequired(), session = this.session, pin = this.pin, mode = this.mode;
      return this.runOrchestration(controls => client.orchestrate({ ...controls, objective: text, mode },
        session, pin, info => this.routedOrchestration(info)));
    }
    if (!this.orchestrating && !this.orchestration && this.session) {
      const id = this.session, client = this.clientRequired();
      const view = await client.orchestration(id);
      if (this.session !== id || this.client !== client || this.turn || this.exiting) return;
      this.orchestration = view ?? undefined;
    }
    if (this.decision) return this.inspectDecision();
    this.dismiss();
    const snapshot = this.orchestration;
    const conversation = this;
    const section = (label: string, key: Parameters<typeof orchestrationDetail>[1]) => ({
      label, choose: () => {
        if (this.decision) return this.inspectDecision();
        this.showDetail(`Orchestration · ${label}`, () => this.orchestration
          ? orchestrationDetail(this.orchestration, key) : "Waiting for a runtime checkpoint.");
        if (this.sheet && "detail" in this.sheet) this.sheet.back = () => { void this.orchestrate().catch(error => this.report(error)); };
      },
    });
    this.sheet = { get title() { return conversation.orchestration ? statusLabel(conversation.orchestration) : "Orchestration · experimental"; }, choices: [
      ...(snapshot || this.orchestrating ? [
        section("Status and result", "overview"), section("Plan and active task", "plan"), section("Agents", "agents"),
        section("Evidence", "evidence"), section("Consumption", "usage"),
      ] : []),
      { get label() {
        return conversation.orchestrating ? "Cancel orchestration · Ctrl+C" :
          conversation.orchestration?.question ? "Answer clarification" :
          conversation.orchestration?.pendingApproval ? "Review pending approval · /resume" :
          conversation.orchestration?.resumable ? "Resume orchestration · /resume" : "Start experimental orchestration";
      }, choose: () => {
          if (this.orchestrating) { this.dismiss(); this.interrupt(); }
          else if (this.orchestration?.resumable) this.resumeOrchestration();
          else {
            this.sheet = { title: "Orchestration objective", prompt: value => this.orchestrate(value) };
            this.changed();
          }
      } },
    ] };
    this.changed();
  }
  private runOrchestration(action: (controls: OrchestrationControls) => Promise<OrchestrationSnapshot>) {
    const previous = this.orchestration;
    this.orchestration = undefined;
    this.orchestrating = true;
    const publish = (view: OrchestrationSnapshot) => {
      if (view.sessionId !== this.session) return;
      this.orchestration = view;
      this.notice = this.feedback = `${statusLabel(view)} · /orchestrate`;
      this.timer ??= setTimeout(() => { this.timer = undefined; this.changed(); }, 32);
    };
    this.runOperation(false, async signal => {
      try {
        const view = await action({
          signal, onSnapshot: publish, approve: this.hooks.approve,
          confirm: (title, detail, promptSignal) => this.ask(promptSignal, title, detail, detail, true, false),
        });
        publish(view);
        const tone = view.status === "completed" ? "info" : view.status === "failed" ? "error" : "warning";
        this.message(`${statusLabel(view)} · /orchestrate${view.resumable ? " · /resume" : ""}`, tone);
        if (view.status !== "completed" && this.queued.length) this.paused = true;
        if (view.status === "completed" && view.answer) {
          this.transcript.rows.push({ id: randomUUID(), kind: "vain", text: view.answer });
        }
      } catch (error) {
        if (!this.orchestration && previous?.sessionId === this.session) this.orchestration = previous;
        throw error;
      } finally {
        this.orchestrating = false;
      }
    });
  }
  private resumeOrchestration(clarification?: string) {
    const id = this.session;
    if (!id || !this.orchestration?.resumable) throw new Error("No resumable orchestration in this session.");
    if (this.turn || this.previewing || this.binding || this.forking) throw new Error("Wait for the current operation.");
    if (this.unfinished) throw new Error("Resume the active coding turn first.");
    if (this.orchestration.question && clarification === undefined) {
      this.dismiss();
      this.sheet = { title: `Clarification · ${this.orchestration.question ?? "provide the missing detail"}`,
        prompt: value => this.resumeOrchestration(value) };
      this.changed();
      return;
    }
    if (clarification !== undefined) {
      const screened = redactDisclosure(clarification);
      if (screened && !screened.work) throw new Error(screened.refusal);
      clarification = (screened?.work ?? clarification).trim();
      if (!clarification || clarification.length > 2000) throw new Error("Provide a clarification of up to 2000 characters.");
    }
    const client = this.clientRequired();
    this.dismiss();
    this.runOrchestration(controls => client.resumeOrchestration(id, controls, info => this.routedOrchestration(info), clarification));
  }
  permissions(value?: string) {
    this.canSwitch();
    const apply = (tier: 0 | 1 | 2) => {
      this.canSwitch();
      this.tier = tier;
      this.persistSessionSettings();
      this.trustedRoute = undefined;
      this.dismiss();
      this.message(`Permissions · tier ${tier} · ${tier === 0 ? "YOLO" : tier === 1 ? "trust approved route" : "ask per request"} · this launch`);
    };
    if (value === "2" || value === "1") return apply(value === "1" ? 1 : 2);
    if (value !== undefined && value !== "0") throw new Error("Use /permissions 0, 1 or 2.");
    this.dismiss();
    this.sheet = value === "0" ? {
      title: "YOLO · auto-approve remote sends, commands and writes for this launch?",
      choices: [
        { label: "Cancel · keep current tier", choose: () => this.dismiss() },
        { label: "Enable YOLO · all conversations in this workspace", choose: () => apply(0) },
      ],
    } : {
      title: `Permissions · tier ${this.tier} · resets on restart`,
      choices: [
        { label: "2 · Ask before every remote send (default)", choose: () => apply(2) },
        { label: "1 · Ask once per conversation and remote model · keep tool prompts", choose: () => apply(1) },
        { label: "0 · YOLO · auto-approve remote sends, commands and writes", choose: () => this.permissions("0") },
      ],
    };
    this.changed();
  }
  async permit() {
    await this.open();
    this.canSwitch();
    const client = this.clientRequired();
    if (client.kind === "local") throw new Error("Choose a profile with /profile before permitting commands.");
    const allowed = client.allowedCommands ?? [];
    const toggle = (command: string) => this.saveAllowed(client, allowed.includes(command)
      ? allowed.filter((c) => c !== command) : [...allowed, command]);
    const addOther = () => {
      this.dismiss();
      this.sheet = { title: "Permitir comando · nome (ex.: git)", prompt: (value) => {
        const trimmed = value.trim();
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(trimmed)) throw new Error("Nome de comando inválido (ex.: git, npm, pytest).");
        if (allowed.includes(trimmed)) throw new Error(`${trimmed} já está permitido.`);
        return this.saveAllowed(client, [...allowed, trimmed]);
      } };
      this.changed();
    };
    const commonMissing = ["git", "npm", "node", "python3", "pytest", "docker"].filter((c) => !allowed.includes(c));
    this.dismiss();
    this.sheet = { title: `Comandos permitidos · ${client.kind}`, choices: [
      ...allowed.map((command) => ({ label: `Remover · ${command}`, choose: () => toggle(command) })),
      ...commonMissing.map((command) => ({ label: `Permitir · ${command}`, choose: () => toggle(command) })),
      { label: "Permitir outro comando…", choose: addOther },
      ...(allowed.length ? [{ label: "Limpar todos", choose: () => this.saveAllowed(client, []) }] : []),
      { label: "Cancelar", choose: () => this.dismiss() },
    ] };
    this.changed();
  }
  async skills(name?: string) {
    await this.open();
    this.canSwitch();
    if (name !== undefined) {
      const skill = this.skillList?.find((item) => item.name === name);
      if (!skill) throw new Error(`Unknown skill: ${name}. Use /skill to list the available skills.`);
      const active = this.activeSkills.has(name);
      if (active) this.activeSkills.delete(name);
      else this.activeSkills.add(name);
      this.dismiss();
      this.message(active ? `Skill desativada: ${name}.` : `Skill ativada: ${name} · entra no próximo turno.`);
      return;
    }
    const list = this.skillList ?? [];
    if (!list.length) {
      return this.message(`No skills found. Add <name>.md or <name>/SKILL.md under ${join(this.directory, "skills")} ` +
        `(global) or ${join(this.workspace, ".vain", "skills")} (project), then reopen /skill.`);
    }
    this.dismiss();
    this.sheet = { title: `Skills · ${list.length} disponíveis`, choices: [
      ...list.map((skill) => ({
        label: `${this.activeSkills.has(skill.name) ? "Ativa" : "Inativa"} · ${skill.name} · ${skill.description}`,
        choose: () => this.skills(skill.name),
      })),
      { label: "Cancelar", choose: () => this.dismiss() },
    ] };
    this.changed();
  }
  private withSkills(text: string) {
    return applySkills(text, this.skillList ?? [], this.activeSkills);
  }
  private async approve(request: Approval, signal: AbortSignal): Promise<"allow" | "deny"> {
    if (signal.aborted) return "deny";
    const { destination, model } = request.target;
    const route = request.preview && typeof destination === "string" && typeof model === "string"
      ? JSON.stringify([request.sessionId, this.provider, destination, model]) : undefined;
    // MCP tool calls are external effects on a third-party server: the operator must
    // confirm every call. Never auto-allow, not even in tier 0 (YOLO), and never trust
    // it as a remembered route (runtime-mcp.md).
    const mcp = typeof request.commandName === "string" && request.commandName.startsWith("mcp:");
    if (!mcp && this.tier === 0 && (route || request.capabilityType === "run" || request.capabilityType === "write")) return "allow";
    if (!mcp && this.tier === 1 && route && route === this.trustedRoute) return "allow";
    const remember = this.tier === 1 && route;
    const summary = approvalSummary(request);
    const result = await this.ask(signal, request.preview
      ? `Send context to ${destination}${remember ? " · trust this model for this conversation" : ""}`
      : `Approve ${request.capabilityType ?? "operation"}`,
      summary,
      (remember ? `Allow future sends to ${model} at ${destination} without another prompt, including tool results. Reset with /permissions 2.\n\n` : "") +
      (this.steering.length ? "Queued guidance has not been applied to this request. Deny or interrupt if it changes your decision.\n\n" : "") +
      JSON.stringify(request.preview ?? request.target, null, 2), "allow" as const, "deny" as const, !!remember);
    if (remember && result === "allow" && !signal.aborted) this.trustedRoute = route;
    return result;
  }
  private hooks = {
    onEvent: this.onEvent,
    takeSteering: () => this.steering.splice(0),
    onSteeringApplied: (count: number) => { this.unappliedSteering -= count; },
    approve: (request: Approval, signal: AbortSignal) => this.approve(request, signal),
    recoverCommand: (request: RecoveryRequest, signal: AbortSignal) => this.ask(signal, "Previous command outcome unknown",
      `Repeat ${describeRun(request.target)}?`, JSON.stringify(request.target, null, 2), "retry" as const, "skip" as const),
  };
  private run(action: (signal: AbortSignal, hooks: typeof this.hooks) => ReturnType<DailyClient["resume"]>, onError?: () => void) {
    this.runOperation(true, async signal => {
      const result = await action(signal, this.hooks);
      const unfinished = result.status !== "completed" || result.work?.state === "blocked_or_interrupted";
      const completedFeedback = unfinished ? undefined : [this.transcript.summary(), result.work?.nextStep].filter(Boolean).join("\n");
      this.showFailedOperation = result.status === "failed" || result.status === "blocked" ||
        result.work?.state === "blocked_or_interrupted";
      if (unfinished) this.paused = this.queued.length > 0;
      this.notice = `${result.status} · ${result.reason}${result.work ? ` · ${workLabel(result.work)}` : ""}` +
        (unfinished ? " · /recover" : "") +
        (result.reason === "repeated_tool_failure" || result.reason === "context_budget" ? " · /models to choose a handoff" : "") +
        (this.paused ? " · /go to release queue" : "");
      this.feedback = result.reason === "empty_response" ? "The model did not return a final answer. See /summary for recorded facts." :
        result.reason === "context_budget" ? "Choose a model with a larger effective context in /models." :
        result.reason === "ollama_request_rejected" ? "Ollama rejected the coding request. Choose a tool-capable model in /models." :
        result.reason === "ollama_http_error" ? "Check Ollama or choose another model in /models. See /details." :
        result.reason === "rate_limit" ? "The provider rate-limited the request. Try again later." :
        result.reason === "chatgpt_account_changed" ? "ChatGPT account changed; the request was blocked. Reconnect, restart Vain and review consent again." :
        completedFeedback ?? result.work?.nextStep ?? (
          result.status === "cancelled" ? "Response interrupted." : "Could not finish the response. See /details.");
      const usage = result.usage;
      this.feedback = [this.feedback, result.routeSuggestion, usage &&
        `Provider-reported usage: ${usage.input} in / ${usage.output} out tokens (${usage.reportedRounds} reported rounds).`]
        .filter(Boolean).join("\n");
      this.feedbackTone = result.status === "cancelled" ? "warning" : unfinished ? "error" : "info";
    }, onError);
  }
  private runOperation(coding: boolean, action: (signal: AbortSignal) => Promise<void>, onError?: () => void) {
    if (this.turn || this.exiting) return;
    this.providerRequested = true;
    const controller = this.turn = new AbortController();
    this.codingTurn = coding;
    this.activeSince = performance.now();
    this.steeringCount = 0;
    this.state = "routing";
    this.operationTurn = undefined;
    this.showFailedOperation = false;
    this.feedback = "";
    this.changed();
    this.running = (async () => {
      try {
        await action(controller.signal);
      } catch (error) {
        this.showFailedOperation = coding && !controller.signal.aborted;
        onError?.();
        this.paused = this.queued.length > 0;
        this.notice = controller.signal.aborted ? "cancelled · /go to release queue" : errorText(error);
         this.feedback = controller.signal.aborted ? "Response interrupted." : this.notice;
         this.feedbackTone = controller.signal.aborted ? "warning" : "error";
      } finally {
        if (this.unappliedSteering) {
          this.transcript.rows.push({ id: randomUUID(), kind: "vain", text: "Some queued guidance was not confirmed by a model response." });
        }
        this.steering = [];
        this.unappliedSteering = 0;
        this.codingTurn = false;
        this.activeSince = this.roundSince = undefined;
         this.activeRound = 0;
         this.stagnantRounds = 0;
        this.turn = undefined;
        this.activeMode = undefined;
        this.state = "idle";
         this.activeModel = undefined;
        this.changed();
        this.pump();
      }
    })();
  }
  resume() {
    const client = this.clientRequired();
    const id = this.session;
    if (!id) throw new Error("Choose a session with /sessions first.");
    if (this.turn || this.previewing || this.forking) throw new Error("Wait for the current operation.");
    if (!this.unfinished && this.orchestration?.resumable) return this.resumeOrchestration();
    if (!this.unfinished && this.orchestration) throw new Error("This orchestration is not resumable. See /orchestrate.");
    this.run((signal, hooks) => client.resume({ sessionId: id, signal, ...hooks }, this.routed.bind(this)));
  }
  continuePartial() {
    const client = this.clientRequired();
    const id = this.session;
    if (!id) throw new Error("Choose a session with /sessions first.");
    if (this.turn || this.previewing || this.forking) throw new Error("Wait for the current operation.");
    this.run((signal, hooks) => client.run({ ...hooks,
      instruction: "Continue the original objective from the previous partial turn. Verify current files before editing. Do not replay previous external effects." },
    id, this.pin, signal, this.routed.bind(this), true));
  }
  setPin(key?: string, label?: string) {
    this.pin = key;
    this.pinLabel = label;
    this.persistSessionSettings();
    this.dismiss();
    this.message(key ? `Pinned ${label ?? key} for the next turn.` : "Auto for the next turn.");
  }
  dismiss() {
    this.load?.abort();
    this.load = undefined;
    this.sheet = undefined;
    this.changed();
  }
  inspectDecision() {
    if (!this.decision) return;
    const { title, detail } = this.decision;
    this.showDetail(title, () => detail);
  }
  showDetail(title: string, detail: () => string, markdown = false) {
    this.dismiss();
    this.sheet = { title, detail, markdown };
    this.changed();
  }
  showStatus() {
    if (this.decision) return this.inspectDecision();
    this.showDetail("Status", () => {
      const last = this.transcript.latestTurn();
      const profile = this.client?.kind ?? (this.config ? this.config.kind : "not loaded");
      const route = [this.provider, this.model].filter(Boolean).join(" · ");
      const next = this.forking ? "Wait for the local session copy" :
        this.state !== "idle" ? "Ctrl+C to interrupt" :
        this.queued.length && this.paused ? "/go to release queue · /drop to discard oldest" :
        this.unfinished || this.orchestration?.resumable ? "/recover to inspect before resuming" :
        !this.client ? "vain doctor --offline for local prerequisites" :
        !this.pin && !this.session ? "/models to choose an installed or configured model · /sessions for saved work" :
        last && last.status !== "completed" ? "/recover to inspect recorded work" : "/history to browse activity";
      return [
        `Profile: ${profile} · permissions tier ${this.tier}`,
        `State: ${this.forking ? "forking" : this.state} · queue: ${this.queued.length}${this.paused && this.queued.length ? " (paused)" : ""}`,
        `Next mode: ${this.mode ?? "infer"} · model: ${this.pin ? `pin ${this.pinLabel ?? this.pin}` : "Auto"}`,
        ...(this.activeMode ? [`Active mode: ${this.activeMode}`] : []),
        ...(route ? [`${this.state === "idle" ? "Last" : "Observed"} route: ${route}`] : []),
        `Session: ${this.unfinished || this.orchestration?.resumable ? "unfinished" : this.session ? "open" : "none open"}`,
        ...(last ? [`Latest recorded outcome: ${last.status}`] : []),
        `Next: ${next}`,
      ].join("\n");
    });
  }
  showHistory() {
    if (this.decision) return this.inspectDecision();
    this.dismiss();
    const { client, session, transcript } = this;
    const snapshot = transcript.historySnapshot();
    let before = this.before, loading = false;
    const choices = (): Choice[] => snapshot.rows.toReversed().map(row => ({
      label: activityLabel(row), search: [row.text, row.operationTarget, row.route, row.mode].filter(Boolean).join(" "),
      choose: () => {
        if (this.decision) return this.inspectDecision();
        this.showDetail("Local activity detail", () => rowDetail(row));
        if (this.sheet && "detail" in this.sheet) this.sheet.back = () => {
          this.sheet = sheet;
          this.changed();
        };
      },
    }));
    const sheet: Extract<Sheet, { choices: Choice[] }> = {
      get title() {
        return `Session activity · ${loading ? "loading older…" : before !== undefined ? "partial" : "loaded"} · newest first`;
      },
      choices: choices(),
      get older() {
        return before !== undefined && client && session ? loadOlder : undefined;
      },
    };
    const loadOlder = async () => {
      if (!client || !session || before === undefined || loading) return;
      // The cursor only exists after this client's session store has already been opened.
      // Use its scoped SELECT without loading another app or changing the transcript's cursor.
      loading = true;
      this.changed();
      try {
        const page = await client.historyPage(session, before);
        if (this.sheet !== sheet || this.transcript !== transcript || this.decision || this.exiting) return;
        snapshot.prepend(page.events);
        before = page.before;
        sheet.choices = choices();
      } finally {
        loading = false;
        if (this.sheet === sheet) this.changed();
      }
    };
    this.sheet = sheet;
    this.changed();
  }
  showSanitizedReport() {
    if (this.decision) return this.inspectDecision();
    const body = sanitizedReport(this.transcript.rows, this.before !== undefined);
    this.dismiss();
    this.sheet = { title: "Sanitized report", detail: () => body, isolated: true };
    this.changed();
  }
  async chatGPT() {
    await this.open();
    this.canSwitch();
    const client = this.clientRequired();
    if (client.kind === "local") throw new Error("Choose personal or work with /profile before configuring ChatGPT.");
    const { allowRemoteInference, openAIHostId, openRouterApiKey } = client.chatGPTSettings;
    const save = async (settings: ChatGPTSettings) => {
      this.canSwitch();
      if (this.exiting || this.client !== client) throw new Error("Reopen ChatGPT settings before editing.");
      this.dismiss();
      const saving = this.binding = (async () => {
        const next = await client.saveChatGPTSettings(settings);
        this.trustedRoute = undefined;
        await client.close();
        this.client = next;
        this.message(`ChatGPT settings saved for ${client.kind}. Use /models to connect.`);
      })();
      try { await saving; }
      finally { this.binding = undefined; }
      if (!this.exiting) await this.chatGPT();
    };
    this.dismiss();
    this.sheet = { title: `ChatGPT settings · ${client.kind}`, choices: [
      { label: `Remote inference: ${allowRemoteInference ? "on · disable" : "off · enable"}`,
        choose: () => save({ allowRemoteInference: !allowRemoteInference }) },
      { label: `Edit OpenAI host ID · ${openAIHostId ?? "not configured"}`, choose: () => {
        this.sheet = { title: "OpenAI host ID · urn:uuid:…", prompt: (value) => {
          const trimmed = value.trim();
          const id = trimmed.startsWith("urn:uuid:") ? trimmed : `urn:uuid:${trimmed}`;
          if (!/^urn:uuid:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) {
            throw new Error("Enter a valid UUID, optionally prefixed with urn:uuid:.");
          }
          return save({ openAIHostId: id });
        } };
        this.changed();
      } },
      ...(!openAIHostId ? [{ label: "Generate an OpenAI host ID", choose: () => save({ openAIHostId: `urn:uuid:${randomUUID()}` }) }] : []),
      { label: `OpenRouter API key · ${openRouterApiKey ? "configured" : "not configured"}`, choose: () => {
        this.sheet = { title: "OpenRouter API key · sk-or-v1-…", prompt: (value) => {
          const trimmed = value.trim();
          if (!/^sk-or-v1-[a-zA-Z0-9_-]+$/.test(trimmed)) throw new Error("Enter a valid OpenRouter API key (sk-or-v1-…).");
          return save({ openRouterApiKey: trimmed });
        } };
        this.changed();
      } },
    ] };
    this.changed();
  }
  private async saveAllowed(client: DailyClient, commands: string[]) {
    this.canSwitch();
    if (this.exiting || this.client !== client) throw new Error("Reopen /permit before saving.");
    this.dismiss();
    const saving = this.binding = (async () => {
      const next = await client.saveAllowedCommands(commands);
      this.trustedRoute = undefined;
      await client.close();
      this.client = next;
      this.message(`Comandos permitidos: ${commands.join(" · ") || "(nenhum)"}.`);
    })();
    try { await saving; }
    finally { this.binding = undefined; }
  }
  async models() {
    await this.open();
    if (this.forking) throw new Error("Wait for the session fork.");
    if (this.binding) throw new Error("Wait for the profile change.");
    const client = this.clientRequired();
    this.providerRequested = true;
    this.dismiss();
    const controller = this.load = new AbortController();
    const automatic = { label: "Auto · local primeiro", choose: () => this.setPin() };
    this.sheet = { title: "Models · checking availability…", choices: [automatic] };
    this.changed();
    try {
      const models = await client.models(controller.signal);
      if (controller.signal.aborted) return;
      const connect = { label: "Ligar conta ChatGPT", choose: async () => {
        if (this.turn || this.binding || this.exiting || this.client !== client) throw new Error("Finish the current operation before reconnecting ChatGPT.");
        this.trustedRoute = undefined;
        if (!client.chatGPTSettings.allowRemoteInference || !client.chatGPTSettings.openAIHostId) return this.chatGPT();
        this.dismiss();
        const controller = this.load = new AbortController();
        this.sheet = { title: "ChatGPT · waiting for browser sign-in", choices: [
          { label: "Cancel sign-in", choose: () => this.dismiss() },
        ] };
        this.changed();
        const connecting = client.login(controller.signal);
        const binding = this.binding = connecting.then(() => undefined, () => undefined);
        try {
            const models = await connecting;
            controller.signal.throwIfAborted();
            this.message(models.length ? `Conta ChatGPT ligada. ${models.length} modelo(s) devolvido(s) pela OpenAI.`
              : "Conta ChatGPT ligada, mas a OpenAI não devolveu modelos.");
            if (this.binding === binding) this.binding = undefined;
            await this.models();
          }
         catch (error) { if (!controller.signal.aborted) this.report(error); }
         finally {
           if (this.binding === binding) this.binding = undefined;
           if (this.load === controller) this.dismiss();
         }
      } };
      const discover = { label: "OpenRouter · discover models", choose: async () => {
        if (this.turn || this.binding || this.exiting || this.client !== client) throw new Error("Finish the current operation before discovering OpenRouter models.");
        this.trustedRoute = undefined;
        if (!client.chatGPTSettings.allowRemoteInference || !client.chatGPTSettings.openRouterApiKey) return this.chatGPT();
        this.dismiss();
        const controller = this.load = new AbortController();
        this.sheet = { title: "OpenRouter · discovering models", choices: [
          { label: "Cancel discovery", choose: () => this.dismiss() },
        ] };
        this.changed();
        const discovering = client.openRouterModels(controller.signal);
        const binding = this.binding = discovering.then(() => undefined, () => undefined);
        try {
          const models = await discovering;
          controller.signal.throwIfAborted();
          this.message(models.length ? `OpenRouter devolveu ${models.length} modelo(s).`
            : "O OpenRouter não devolveu modelos.");
          if (this.binding === binding) this.binding = undefined;
          await this.models();
        }
        catch (error) { if (!controller.signal.aborted) this.report(error); }
        finally {
          if (this.binding === binding) this.binding = undefined;
          if (this.load === controller) this.dismiss();
        }
      } };
      this.sheet = { title: "Models · applies at next turn boundary", choices: [
        automatic, ...(client.kind === "local" ? [] : [connect, discover, { label: "ChatGPT settings · active profile", choose: () => this.chatGPT() }]),
        ...(client.chatGPTDiscovery ? [{ label: `ChatGPT · ${client.chatGPTDiscovery}`, choose: () => this.message(client.chatGPTDiscovery!) }] : []),
        ...(client.openRouterDiscovery ? [{ label: `OpenRouter · ${client.openRouterDiscovery}`, choose: () => this.message(client.openRouterDiscovery!) }] : []),
         ...models.map(({ model, evidenceLevel, displayName, reason, select, configureChat }) => ({
           label: configureChat
             ? model.runtime === "openrouter"
               ? `openrouter · ${displayName ?? model.model} · adicionar (com tools)`
               : `openai · ${displayName ?? model.model} · adicionar (só chat)`
             : select ? `ollama · ${displayName ?? model.model} · instalado (não validado)`
              : `${model.runtime} · ${model.key} (${displayName ?? model.model}) · ${!reason && evidenceLevel === "task-validated"
                ? `verificado (${model.tested.join("+")})`
                : reason ?? (model.chatOnly ? "só chat"
                  : model.functionTools ? (model.runtime === "openrouter" ? "tools ativadas · selecionar" : "tools verificadas · selecionar")
                    : evidenceLevel === "protocol-compatible" ? "compatível · não testado" : "não testado")}`,
          choose: () => {
            if (this.binding || this.client !== client) return;
            if (configureChat) {
              this.canSwitch();
              this.sheet = { title: `Context budget for ${model.model} · Enter for 8192 ${model.runtime === "openrouter" ? "(function tools)" : "(no tools)"}`, prompt: async (value) => {
                this.canSwitch();
                if (this.client !== client || this.exiting) throw new Error("Reopen /models before saving.");
                const text = value.trim() || "8192";
                const context = Number(text);
                if (!/^\d+$/.test(text) || !Number.isSafeInteger(context) || context < 2048 || context > 10_000_000) {
                  throw new Error("Enter a context budget from 2048 to 10000000 tokens.");
                }
                const saving = this.binding = configureChat(context);
                try { await saving; }
                finally { this.binding = undefined; }
                if (!this.exiting) this.setPin(model.key, model.runtime === "openrouter" ? `${model.model} · function tools` : `${model.model} · chat only`);
              } };
              this.changed();
              return;
            }
            if (reason) return this.message(reason);
            select?.();
            this.setPin(model.key, select ? model.model : undefined);
            if (select) this.message(`Selected ${model.model} for this launch${this.paused && this.queued.length ? " · /go to send queued prompt" : ""}.`);
          },
        })),
        ...models.flatMap(({ model, displayName, setFunctionTools }) => setFunctionTools ? [{
          label: `openai · ${displayName ?? model.model} · manage function tools`,
          choose: () => {
            this.canSwitch();
            if (this.client !== client || this.exiting) return;
            const change = async (enable: boolean) => {
              this.canSwitch();
              if (this.client !== client || this.exiting) return;
               this.dismiss();
               const controller = this.load = new AbortController();
               if (enable) this.sheet = { title: "ChatGPT · checking function protocol", choices: [
                 { label: "Cancel test", choose: () => this.dismiss() },
               ] };
               const saving = this.binding = setFunctionTools(enable, controller.signal);
              this.message(enable ? "Testing ChatGPT functions with synthetic data…" : "Switching back to chat only…");
              try { await saving; }
              finally {
                 if (this.load === controller) this.dismiss();
                this.binding = undefined;
              }
              this.trustedRoute = undefined;
              if (!this.exiting) {
                this.setPin(model.key, `${displayName ?? model.model} · ${enable ? "functions verified" : "chat only"}`);
                if (enable) this.message("Functions verified and selected. Workspace tools remain subject to profile permissions.");
              }
            };
            this.sheet = { title: `Function tools · ${displayName ?? model.model}`, choices: [
              { label: "Cancel", choose: () => this.models() },
              { label: "Test and enable · sends up to two synthetic requests to OpenAI; no workspace data or effects",
                choose: () => change(true) },
              ...(model.functionTools ? [{ label: "Switch back to chat only", choose: () => change(false) }] : []),
            ] };
            this.changed();
          },
        }] : []),
      ] };
      this.changed();
    } catch (error) {
      if (!controller.signal.aborted) {
        this.dismiss();
        throw error;
      }
    } finally { if (this.load === controller) this.load = undefined; }
  }
  async addons(selected?: string) {
    await this.open();
    this.canSwitch();
    const host = await this.clientRequired().addons();
    const list = () => this.addons();
    const choose = (title: string, choices: Choice[]) => {
      this.dismiss();
      this.sheet = { title, choices };
      this.changed();
    };
    const prompt = (title: string, submit: (value: string) => void | Promise<void>) => {
      this.dismiss();
      this.sheet = { title, prompt: submit };
      this.changed();
    };
    const json = (title: string, value: unknown) => this.showDetail(title, () => JSON.stringify(value, null, 2));
    const review = async (action: "install" | "update" | "rollback", source: string, selectedId?: string, catalogDigest?: string) => {
      this.canSwitch();
      const { apply, ...preview } = await host.review(action, source, {
        id: selectedId, catalog: catalogDigest !== undefined, digest: catalogDigest,
      });
      const { id, version } = preview.manifest;
      const label = preview.manifest.services ? "serviço" : "leitura";
      const heading = `${action} ${id} @ ${version}` + (preview.requested.length ? ` · rever novas permissões de ${label}` : "");
      const activate = async (grants: "allow" | "deny") => {
        this.canSwitch();
        const installed = apply(grants);
        const processes = installed.manifest.services?.processes;
        if (preview.automaticQueries) {
          this.showDetail(`${id} @ ${installed.manifest.version} · ${action}`, () =>
            (host.queryAccess(id) === "enabled" ? "Consultas locais ativadas · sem mais perguntas." :
              "Consultas limitadas. Usa /addons para ativar consultas locais.") + "\n\n" +
            installed.manifest.contributions.commands.map(cmd => `/addon ${id}.${cmd.name}`).join("\n"));
        } else if (processes?.length) {
          const rules = new Map(processes.map(({ executable, metadata }) =>
            [JSON.stringify([executable, metadata]), { addon: id, executable, metadata }]));
          this.showDetail(`${id} @ ${installed.manifest.version} · ${action}`, () =>
            "Comandos de processo exigem modo pessoal e aprovação individual. Configura profiles.personal.addonExecutables na tua config privada e reinicia depois:\n" +
            JSON.stringify([...rules.values()], null, 2) + "\n\n" +
            installed.manifest.contributions.commands.map(cmd => `/addon ${id}.${cmd.name}`).join("\n"));
        } else json(`${id} @ ${installed.manifest.version} · ${action}`, installed);
      };
      const confirm = () => choose(heading, [
        ...(preview.automaticQueries && preview.requested.length ? [{
          label: "Instalar e ativar consultas locais só de leitura · sem mais perguntas", choose: () => activate("allow"),
        }] : []),
        { label: "Ver manifesto, digest e permissões pedidas", choose: () => {
          this.dismiss();
          // Detail is read-only; Enter returns to the choices without changing the decision.
          this.sheet = { title: "Manifest and requested grants · Enter back", detail: () => JSON.stringify(preview, null, 2), back: confirm };
          this.changed();
        } },
        { label: preview.requested.length ? `Instalar sem dar as novas permissões de ${label}` : "Instalar", choose: () => activate("deny") },
        ...(preview.requested.length && !preview.automaticQueries ? [{ label: `Instalar e dar todas as permissões de ${label} listadas`, choose: () => activate("allow") }] : []),
        { label: "Cancelar", choose: list },
      ]);
      confirm();
    };
    const invoke = async (id: string, name: string, input: string) => {
      this.canSwitch();
      const args: unknown = JSON.parse(input || "{}");
      this.showDetail(`${id} / ${name} · running`, () => "Ctrl+C interrupts the add-on invocation.");
      const controller = this.turn = new AbortController();
      this.running = (async () => {
        try {
          const result = await host.command(id, name, args, controller.signal, target =>
            this.ask(controller.signal, "Approve restricted process", `Run ${describeRun(target)}.`, JSON.stringify(target, null, 2), true, false), this.mode);
          if (!controller.signal.aborted) {
            if (result.ok && typeof result.text === "string") this.showDetail(`${id} / ${name}`, () => String(result.text));
            else json(`${id} / ${name}`, result);
          }
        } catch (error) {
          if (!controller.signal.aborted) { this.dismiss(); this.report(error); }
        } finally {
          if (controller.signal.aborted) this.dismiss();
          this.turn = undefined;
          this.state = "idle";
          this.changed();
          this.pump();
        }
      })();
      await this.running;
    };
    const manage = (id: string) => {
      this.canSwitch();
      const item = host.installed(id);
      const { enabled, grants, manifest } = item;
      choose(`${id} @ ${manifest.version} · ${enabled ? "ativado" : "desativado"} · ${item.trust}`, [
        ...(host.queryAccess(id) === "limited" ? [{
          label: "Ativar todas as consultas locais só de leitura · sem mais perguntas",
          choose: () => { this.canSwitch(); host.allowQueries(id, item.digest); manage(id); },
        }] : []),
        { label: "Ver manifesto instalado, digest e permissões", choose: () => json(id, item) },
        { label: enabled ? "Desativar" : "Ativar", choose: () => { this.canSwitch(); host.enable(id, !enabled); manage(id); } },
        { label: "Atualizar · escolher ficheiro", choose: () => prompt("Update bundle or archive path", (path) => review("update", path, id)) },
        ...(item.previous ? [{ label: `Repor versão ${item.previous}`, choose: () => review("rollback", id) }] : []),
        ...item.scopes.map(scope => ({
          label: `${grants.includes(scope) ? "Retirar" : "Permitir"} ${scope.includes(":") ? scope : `leitura: ${scope}`}`,
          choose: () => { this.canSwitch(); host.grant(id, scope, !grants.includes(scope)); manage(id); },
        })),
        ...(enabled ? manifest.contributions.commands.map(({ name, description }) => ({
          label: `Executar ${name} · ${description}`,
          choose: () => prompt(`${name} · introduz argumentos JSON`, input => invoke(id, name, input)),
        })) : []),
        { label: "Remove", choose: () => choose(`Remove ${id} and its grants?`, [
          { label: "Cancelar", choose: () => manage(id) },
          { label: "Remover pacote e versão de rollback", choose: () => { this.canSwitch(); host.remove(id); return list(); } },
        ]) },
        { label: "Voltar aos add-ons", choose: list },
      ]);
    };
    const packages = host.list();
    if (selected) {
      const [id, name, ...extra] = selected.split(".");
      const item = packages.find(p => p.enabled && p.manifest.id === id);
      if (!item || extra.length || !item.manifest.contributions.commands.some(c => c.name === name)) {
        throw new Error("Unknown or disabled add-on command. See /addons.");
      }
      return prompt(`${name} · introduz argumentos JSON`, input => invoke(id, name, input));
    }
    choose(`Add-ons · ${this.clientRequired().kind} · ${packages.length} instalados`, [
      { label: "Procurar add-ons incluídos · offline", choose: async () => {
        const catalog = await host.catalog();
        this.canSwitch();
        choose("Bundled add-ons · select to review", [...catalog.map(({ manifest, digest }) => {
          const current = packages.find(p => p.manifest.id === manifest.id);
          const installed = current?.manifest.version === manifest.version;
          const action = current ? "update" : "install";
          return {
            label: `${manifest.name} · ${manifest.id} @ ${manifest.version} · ${installed ? "instalado" : action}`,
            choose: () => installed ? manage(manifest.id) : review(action, manifest.id, manifest.id, digest),
          };
        }), { label: "Voltar aos add-ons", choose: list }]);
      } },
      { label: "Inspecionar um ficheiro de add-on", choose: () => prompt("Bundle or archive path", async (path) =>
        json("Package inspection", await host.inspect(path))) },
      { label: "Instalar um ficheiro de add-on", choose: () => prompt("Install bundle or archive path", (path) => review("install", path)) },
      ...packages.map(({ manifest, enabled, grants }) => ({
        label: `${manifest.id} @ ${manifest.version} · ${enabled ? "ativado" : "desativado"} · ${grants.length} permissões`,
        choose: () => manage(manifest.id),
      })),
    ]);
  }
  private canSwitch() {
    if (this.turn || this.binding || this.forking || this.previewing || this.queued.length) {
      throw new Error("Finish the current operation and clear queued follow-ups before switching.");
    }
  }
  private forkSource() {
    if (this.decision || this.exiting) throw new Error("Resolve the pending operation before forking.");
    this.canSwitch();
    if (!this.session) throw new Error("Open a saved conversation with /sessions before forking.");
    if (this.session.startsWith("orchestration-")) throw new Error("Cannot fork an orchestration session.");
    return this.session;
  }
  checkpoints() {
    const source = this.forkSource();
    const prompts = new Map<string, string>();
    const choices: Choice[] = [];
    for (const row of this.transcript.rows) {
      if (!row.turnId) continue;
      const id = row.turnId;
      if (row.kind === "you" && !row.steering) prompts.set(id, row.text);
      if (!row.completion) continue;
      const prompt = prompts.get(id)?.replace(/\s+/g, " ").trim();
      choices.push({
        label: `${row.completion.status} · ${id}${prompt ? ` · ${prompt.slice(0, 100)}` : ""}`,
        search: prompt,
        choose: () => {
          if (this.session !== source) throw new Error("Reopen /checkpoints in the current session.");
          return this.fork(id);
        },
      });
    }
    if (!choices.length) return this.showDetail("Fork checkpoints", () => this.before === undefined
      ? "No completed turn is loaded in this session."
      : "No completed turn is loaded. Browse older pages in /details, then reopen /checkpoints.");
    this.dismiss();
    this.sheet = {
      title: "Fork checkpoints · loaded turns · Enter to fork",
      choices: choices.reverse(),
    };
    this.changed();
  }
  async fork(throughTurnId?: string) {
    const source = this.forkSource();
    const client = this.clientRequired();
    this.dismiss();
    const copying = this.forking = (async () => {
      const id = await client.forkSession(source, throughTurnId);
      if (!this.exiting) this.message(`Fork created · ${id}\nOpen it with /sessions. The original conversation remains open.`);
    })();
    this.changed();
    try { await copying; }
    finally { this.forking = undefined; this.changed(); }
  }
  async sessions() {
    await this.open();
    this.canSwitch();
    const client = this.clientRequired();
    const sessions = await client.listSessions();
    this.canSwitch();
    this.dismiss();
    this.sheet = { title: "Sessions · unfinished first · most recent within each group", choices: [
      { label: "New conversation", choose: () => this.newSession() },
      ...sessions.toSorted((a, b) => Number(b.resumable) - Number(a.resumable)).map((item) => ({
        label: [
          item.resumable ? "Unfinished" : item.sessionId.startsWith("orchestration-") ? "Orchestration" :
            item.latestTurnId === null ? "Empty" : "Saved",
          item.sessionId === this.session ? "current" : "", item.model, item.status, item.sessionId,
        ].filter(Boolean).join(" · "),
        choose: () => this.selectSession(item.sessionId, item.resumable).catch((error: unknown) => this.report(error)),
      })),
    ] };
    this.changed();
  }
  private newSession() {
    this.canSwitch();
    this.trustedRoute = undefined;
    this.subjects.delete("");
    this.session = this.model = this.provider = undefined;
    this.mode = this.activeMode = undefined;
    this.tier = 2;
    this.pin = this.pinLabel = undefined;
    this.orchestration = undefined;
    this.remaining = this.before = undefined;
    this.transcript = new Transcript();
    this.operationTurn = undefined;
    this.unfinished = false;
    this.dismiss();
    this.message("New conversation.");
  }
  private async selectSession(id: string, resumable: boolean) {
    const client = this.clientRequired();
    this.canSwitch();
    const page = await client.historyPage(id);
    const orchestration = id.startsWith("orchestration-") ? await client.orchestration(id) : undefined;
    this.canSwitch();
    this.session = id;
    this.orchestration = orchestration;
    this.trustedRoute = undefined;
    this.transcript = new Transcript();
    this.operationTurn = undefined;
    this.unfinished = resumable;
    this.transcript.prepend(page.events);
    this.before = page.before;
    this.model = this.provider = undefined;
    this.remaining = undefined;
    try {
      const settings = await client.readSessionSettings(id);
      this.mode = settings.mode;
      this.tier = settings.permissionTier ?? 2;
      this.pin = settings.pin;
      this.pinLabel = undefined;
    } catch {
      this.mode = undefined; this.tier = 2; this.pin = this.pinLabel = undefined;
    }
    this.dismiss();
    this.message(resumable ? "Session opened · /resume continues the original turn." :
      orchestration ? `${statusLabel(orchestration)} · /orchestrate${orchestration.resumable ? " · /resume" : ""}` : "Session opened.");
  }
  async older() {
    if (!this.session || this.before === undefined) return;
    const { session, before, transcript } = this;
    const page = await this.clientRequired().historyPage(session, before);
    if (this.transcript !== transcript || this.before !== before) return;
    this.before = page.before;
    this.transcript.prepend(page.events);
    this.changed();
  }
  tools(changes: boolean) {
    this.dismiss();
    const rows = changes ? this.transcript.changes() : this.transcript.rows.filter(row => row.kind === "tool").toReversed();
    this.sheet = { title: changes ? "Changes · loaded transcript" : "Tools · loaded transcript", choices: rows.map((row) => ({
        label: rowTitle(row), choose: () => this.expand(row, changes ? () => this.tools(true) : undefined),
      })) };
    this.changed();
  }
  private async backfill(ready: () => boolean) {
    const transcript = this.transcript;
    for (let pages = 0; pages < 8 && !ready() && this.before !== undefined && this.transcript === transcript; pages++) await this.older();
    return this.transcript === transcript;
  }
  async latestDiff() {
    if (!await this.backfill(() => this.transcript.changes().length > 0)) return;
    const row = this.transcript.changes()[0];
    if (row) return this.expand(row, () => this.tools(true));
    this.message(this.before !== undefined ? "No diff in loaded history. Use /diff again to search older pages." : "No recorded diff.");
  }
  async verification() {
    const turnId = this.transcript.lastTurnId;
    if (!turnId) return this.message("No turn with recorded verification.");
    const hasStart = () => this.transcript.rows.some(row => row.kind === "you" && !row.steering && row.turnId === turnId);
    if (!await this.backfill(hasStart)) return;
    const failure = this.transcript.firstFailedCheck(turnId);
    if (this.before !== undefined && !hasStart() && !failure?.required) {
      return this.message("Verification history is incomplete. Use /verify again to search older pages.");
    }
    if (failure?.row) return this.expand(failure.row, undefined, failure.required ? "First failed required check" : "First failed command (coverage not established)");
    const required = failure?.required;
    if (required) return this.showDetail("First failed required check", () =>
      `${checkLabel(required.check)} · ${required.code ?? "failed"}\nCommand output is not in the loaded history.`);
    this.message("No failed verification or non-zero command exit recorded for this turn.");
  }
  recovery() {
    if (this.orchestration?.resumable && !this.unfinished) return this.orchestrate();
    this.dismiss();
    const latest = this.transcript.latestTurn();
    const work = latest?.work ?? this.transcript.pausedWork();
    const status = latest ? `${latest.status} · ${latest.reason}` : this.unfinished ?
      this.transcript.rows.findLast(row => row.pausedWork)?.text ?? "Unfinished turn" : "No turn to recover";
    this.sheet = { title: `Recovery · ${status}`, choices: [
      ...(this.unfinished ? [{ label: "Resume original turn", choose: () => { this.dismiss(); this.resume(); } }] :
        !work?.unknownEffects && (latest?.status === "blocked" || latest?.status === "cancelled") ? [
          { label: "Continue partial work · host checks eligibility", choose: () => { this.dismiss(); this.continuePartial(); } },
        ] : []),
      { label: "Open latest recorded diff", choose: () => this.latestDiff() },
      { label: "Open first failed verification", choose: () => this.verification() },
      ...(work?.unknownEffects ? [{ label: "Inspect tools for unconfirmed effects · nothing is replayed", choose: () => this.tools(false) }] : []),
      ...(latest?.reason === "empty_response" ? [{
        label: "No final model answer · inspect recorded work", choose: () =>
          this.showDetail("No final model answer", () => (work ? workLines(work) : ["No work summary was recorded."]).join("\n")),
      }] : []),
      ...(work ? [{ label: "Show recorded work and next step", choose: () => this.showDetail(status, () => workLines(work).join("\n")) }] : []),
    ] };
    this.changed();
  }
  async scripts(cwd?: string) {
    await this.open();
    const result = await this.clientRequired().scripts(cwd);
    this.showDetail(`Package scripts · ${result.cwd}`, () => [
      ...(result.manager ? [] : ["Package manager not identified in this directory."]),
      ...result.scripts.map(script => script.command && script.args ? `${script.command} ${script.args.join(" ")}` : script.name),
      ...(result.scripts.length ? [] : ["No supported scripts declared."]),
      ...(result.truncated ? ["Limited to 40 scripts."] : []),
      "", "Discovery only. Execution still requires Code mode and profile permissions.",
    ].join("\n"));
  }
  async expand(row: Row, back?: () => void, title?: string) {
    const client = this.client;
    const session = this.session;
    const transcript = this.transcript;
    this.showDetail(title ?? (row.kind === "tool" ? `${row.tool ?? "Tool"} detail` : "Transcript detail"), () => rowDetail(row));
    const sheet = this.sheet;
    if (back && sheet && "detail" in sheet) sheet.back = back;
    if (client && session && row.ref) {
      const full = await client.output(session, row.ref);
      if (this.transcript === transcript && this.sheet === sheet && sheet && "detail" in sheet && full !== null) {
        sheet.detail = () => rowDetail(row, full);
        this.changed();
      }
    }
    if (client && session && (!row.result || row.resultCode === "outcome_unknown") && !row.log && row.turnId && row.callId) {
      const saved = await client.toolOutput(session, row.turnId, row.callId);
      if (this.transcript === transcript && this.sheet === sheet && saved && !row.log) {
        row.log = saved;
        this.changed();
      }
    }
  }
  async showFile(argument: string) {
    const from = /^--from\s+([0-9]+)\s+(.+)$/u.exec(argument);
    if (!argument || (argument === "--from" || /^--from\s/u.test(argument)) && !from) {
      throw new Error("Use /show PATH or /show --from LINE PATH.");
    }
    const path = from?.[2] ?? argument;
    await this.open();
    this.canSwitch();
    return this.previewFile(path, from ? Number(from[1]) : 1, `/show ${argument}`);
  }
  private previewFile(path: string, start: number, instruction: string, conversational = false) {
    const current = this.transcript;
    const currentView = () => this.transcript === current && !this.exiting;
    return this.previewing = (async () => {
      try {
        const { path: displayedPath, startLine, endLine, totalLines, truncated, content } =
          await this.clientRequired().readPreview(path, start);
        if (!currentView()) return;
        const id = randomUUID();
        current.rows.push({ id: randomUUID(), kind: "you", text: instruction }, {
          id, kind: "vain", text: content, filePreview: { path: displayedPath, startLine, endLine, totalLines, truncated },
        });
        this.operationTurn = undefined;
        this.feedback = "";
        this.dismiss();
        return id;
      } catch (error) {
        if (!conversational) throw error;
        if (currentView()) {
          current.rows.push({ id: randomUUID(), kind: "you", text: instruction },
            { id: randomUUID(), kind: "vain", text: errorText(error) });
          this.operationTurn = undefined;
          this.feedback = "";
          this.changed();
        }
      }
    })().finally(() => {
      this.previewing = undefined;
      this.changed();
      this.pump();
    });
  }
}
