import assert from "node:assert/strict";
import { test } from "node:test";
import { createOrchestrator, createRegistry, summarizeOrchestration } from "vain/runtime/v1";

const local = { id: "fixture-local", model: "scripted", provider: "fixture", destination: "memory",
  remote: false, available: true, protocolCompatible: true, contextWindow: 65_536, capabilities: [] };
const routing = { candidates: [local], destinations: [local], localOnly: true };
const isPlan = req => req.objective.startsWith("Return just one JSON object");
const isProposal = req => req.objective.startsWith("Return just a JSON object with instructions");
const task = (id, fields = {}) => ({ id, objective: id, dependsOn: [], capabilities: [], toolNames: [],
  resourceIds: [], acceptance: ["Check the synthetic evidence."], ...fields });
const usage = { input: 7, output: 3 };
const taskCounts = completed => ({ pending: 0, running: 0, blocked: 0, completed, failed: 0 });

test("compares explicit direct execution with a dependent DAG using only aggregate metrics", async t => {
  const request = { objective: "Report the fixture maintenance window.", acceptance: ["Cite the window from notes."] };
  const note = "Thursday at 09:00 UTC";
  const report = `Maintenance: ${note} [notes].`;
  const evidence = { note };
  const extract = task("extract", { toolNames: ["read_note"], resourceIds: ["notes"] });
  const compose = task("compose", { dependsOn: ["extract"] });
  const tools = [{
    name: "read_note", description: "Read a synthetic in-memory note", permissions: [], effect: "read",
    inputSchema: { type: "object", additionalProperties: false },
    execute(_input, context) {
      assert.deepEqual(context.resources, { notes: note });
      return { ok: true, text: context.resources.notes };
    },
  }];
  const runtime = createOrchestrator({
    consumerId: "metrics-comparison", routing, factoryMode: "automatic", limits: { corrections: 0, replans: 0 },
    modelFor: () => req => {
      if (isPlan(req)) return { text: JSON.stringify({ kind: "delegate", tasks: [compose, extract] }), usage };
      if (isProposal(req)) {
        const { tools } = JSON.parse(req.objective.split("\n\n").at(-1));
        return { text: JSON.stringify({ instructions: "Work only with the supplied evidence.", capabilities: [], tools,
          model: {}, budget: { modelRounds: 2, toolCalls: 1, timeoutMs: 10_000 } }), usage };
      }
      const { objective } = JSON.parse(req.objective);
      if (objective === "compose") {
        assert.deepEqual(Object.keys(req.resources), ["dependencyEvidence"]);
        assert.deepEqual(req.resources.dependencyEvidence.map(item => item.value), [evidence]);
        assert.deepEqual(req.tools, []);
        return { text: report, usage };
      }
      const direct = objective === request.objective;
      assert.ok(direct || objective === "extract");
      if (req.messages.some(message => message.role === "tool")) return { text: direct ? report : note, usage };
      const calls = [{ name: "read_note", input: {} }];
      return direct ? { calls, usage } : { calls }; // One of the extractor's two rounds is unreported.
    },
    verify({ task, answer, events }) {
      if (task.id === "orchestration-result") {
        const rows = JSON.parse(answer);
        const expected = [{ taskId: "compose", answer: report, evidence }, { taskId: "extract", answer: note, evidence }];
        assert.deepEqual(rows, expected);
        return { ok: true, evidence: report };
      }
      const readNote = events.some(event => {
        if (event.type !== "tool-result" || event.data?.target?.tool !== "read_note") return false;
        const observed = JSON.parse(event.data.result);
        return observed.ok === true && observed.text === note;
      });
      const ok = task.id === "compose" ? !readNote && answer === report
        : readNote && answer === (task.id === "extract" ? note : report);
      return { ok, evidence };
    },
  });

  try {
    const input = { ...request, tools, resources: { notes: note } };
    const direct = await runtime.run({ ...input, mode: "direct" }).result;
    const delegated = await runtime.run({ ...input, mode: "model" }).result;
    assert.equal(direct.tasks.direct.attempts.at(-1).result.answer, report);
    assert.equal(delegated.finalEvidence, report);

    const baseline = summarizeOrchestration(direct);
    const comparison = summarizeOrchestration(delegated);
    assert.deepEqual(baseline, {
      status: "completed", tasks: taskCounts(1), attempts: 1, used: { model: 2, tool: 1, verification: 1 },
      allocatedAgents: 0, corrections: 0, replans: 0, usage: { structuredRoundsWithUsage: 0, taskRoundsWithUsage: 2 },
    });
    assert.deepEqual(comparison, {
      status: "completed", tasks: taskCounts(2), attempts: 2, used: { model: 6, tool: 1, verification: 3 },
      allocatedAgents: 2, corrections: 0, replans: 0, usage: { structuredRoundsWithUsage: 3, taskRoundsWithUsage: 2 },
    });
    t.diagnostic(JSON.stringify({ direct: baseline, delegated: comparison }));
  } finally { runtime.close(); }
});

test("counts retained attempts once and includes superseded attempts in usage coverage", async () => {
  const consumerId = "metrics-replan";
  const registry = createRegistry({ consumerId });
  registry.register({ id: "fixture-worker", version: 1, instructions: "Use the fixture data.",
    capabilities: [], tools: [], model: {}, budget: { modelRounds: 2, toolCalls: 0, timeoutMs: 10_000 } });
  let plans = 0;
  const runtime = createOrchestrator({
    consumerId, registry, routing, limits: { corrections: 0, replans: 1 },
    modelFor: () => req => {
      if (isPlan(req)) {
        const next = ++plans === 1 ? "rejected" : "replacement";
        return { text: JSON.stringify({ kind: "delegate", tasks: [
          task("retained"), task(next, { dependsOn: ["retained"] }),
        ] }), usage };
      }
      return { text: JSON.parse(req.objective).objective, usage };
    },
    verify: ({ task }) => task.id === "rejected"
      ? { ok: false, reason: "Synthetic rejection" }
      : { ok: true, evidence: "synthetic evidence" },
  });

  try {
    const result = await runtime.run({ objective: "Recover from a rejected task.", acceptance: ["Verify the replacement."] }).result;
    const before = structuredClone(result);
    const metrics = summarizeOrchestration(result);
    assert.equal(metrics.status, "completed");
    assert.deepEqual(metrics.tasks, taskCounts(2));
    assert.equal(metrics.replans, 1);
    assert.equal(metrics.attempts, 3);
    assert.equal(metrics.used.model, 5);
    assert.deepEqual(metrics.usage, { structuredRoundsWithUsage: 2, taskRoundsWithUsage: 3 });
    assert.deepEqual(result, before);
  } finally { runtime.close(); registry.close(); }
});
