import type { Approval } from "../core/coding-turn.js";
import type { DailyMode, Decision } from "../sdk/index.js";

/** Presentation projection of the runtime checkpoint, not a second plan or execution store. */
export interface OrchestrationSnapshot {
  sessionId: string;
  objective: string;
  status: string;
  reason?: string;
  strategy?: string;
  activeTask?: string;
  question?: string;
  pendingApproval?: { kind: "agent" | "tool"; task: string };
  answer?: string;
  resumable: boolean;
  tasks: readonly { id: string; objective: string; status?: string; dependsOn: readonly string[];
    acceptance: readonly string[]; reason?: string }[];
  agents: readonly { task: string; id: string; version: number; source: string; model?: string }[];
  evidence: readonly string[];
  usage: readonly { label: string; value: string | number }[];
}

export interface OrchestrationControls {
  signal: AbortSignal;
  onSnapshot(view: OrchestrationSnapshot): void;
  approve(request: Approval, signal: AbortSignal): Promise<Decision>;
  confirm(title: string, detail: string, signal: AbortSignal): Promise<boolean>;
}

export interface OrchestrationInput extends OrchestrationControls {
  objective: string;
  mode?: DailyMode;
}
