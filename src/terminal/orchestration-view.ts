import type { OrchestrationSnapshot } from "../host/orchestration-contract.js";

export const statusLabel = (view: OrchestrationSnapshot) =>
  `Orchestration · ${view.status}${view.activeTask ? ` · ${view.activeTask}` : ""}`;

export function orchestrationDetail(view: OrchestrationSnapshot, section: "overview" | "plan" | "agents" | "evidence" | "usage") {
  switch (section) {
    case "overview": return [
      statusLabel(view), view.reason, `Objective: ${view.objective}`, view.question && `Clarification: ${view.question}`,
      view.pendingApproval && `Pending ${view.pendingApproval.kind} approval for ${view.pendingApproval.task}.`,
      view.answer, view.resumable ? "Use /resume to continue this execution." : "",
    ].filter(Boolean).join("\n\n");
    case "plan": return [
      view.strategy && `Strategy: ${view.strategy}`, view.activeTask && `Active task: ${view.activeTask}`,
      ...view.tasks.map(task => [
        `${task.id} · ${task.status ?? "pending"}`, task.objective,
        `Dependencies: ${task.dependsOn.join(", ") || "none"}`,
        ...task.acceptance.map(criterion => `Acceptance: ${criterion}`), task.reason,
      ].filter(Boolean).join("\n")),
      !view.tasks.length && "No subtasks recorded.",
    ].filter(Boolean).join("\n\n");
    case "agents": return view.agents.map(agent => [
      `${agent.task} · ${agent.id} v${agent.version} · ${agent.source}`, agent.model,
    ].filter(Boolean).join("\n")).join("\n\n") || "No delegated agents recorded.";
    case "evidence": return view.evidence.join("\n\n") || "No evidence recorded.";
    case "usage": return view.usage.length ? view.usage.map(({ label, value }) => `${label}: ${value}`).join("\n") :
      "No consumption reported.";
  }
}
