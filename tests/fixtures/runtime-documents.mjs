// Copy into an ESM consumer workspace with the packed vain dependency.
// Run with Node 24+: node runtime-documents.mjs
import assert from "node:assert/strict";
import {
  createEngine, createFileOrchestrationJournal, createMemoryOrchestrationJournal, createOrchestrator, createRegistry,
  JournalConflictError, selectAgentModel,
} from "vain/runtime/v1";

const resources = { notes: "The agreed maintenance window is Tuesday at 09:00 UTC." };
const report = "Maintenance: Tuesday at 09:00 UTC [notes].";
const acceptance = ["Report the window and cite the source document."];

/** @type {import("vain/runtime/v1").EngineTool} */
const readDocument = {
  name: "read_document",
  description: "Read a synthetic in-memory document by ID.",
  inputSchema: {
    type: "object", properties: { id: { type: "string" } },
    required: ["id"], additionalProperties: false,
  },
  permissions: [],
  effect: "read",
  execute({ id }, { resources }) {
    const text = typeof id === "string" && Object.hasOwn(resources, id) ? resources[id] : undefined;
    /** @type {import("vain/runtime/v1").EngineArguments & { ok: boolean, code?: string }} */
    const result = typeof id === "string" && typeof text === "string"
      ? { ok: true, id, text }
      : { ok: false, code: "missing_document" };
    return result;
  },
};

/** @type {import("vain/runtime/v1").EngineModel} */
const scriptedModel = ({ messages }) => {
  const observation = messages.find(message => message.role === "tool" && message.name === readDocument.name);
  return observation
    ? { text: report }
    : { calls: [{ name: readDocument.name, input: { id: "notes" } }] };
};

const registry = createRegistry({ consumerId: "documents-smoke" });
/** @type {import("vain/runtime/v1").OrchestrationJournal<import("vain/runtime/v1").OrchestrationSnapshot>} */
const journal = createMemoryOrchestrationJournal();
const routing = {
  candidates: [{
    id: "scripted-local", provider: "scripted", destination: "memory", model: "fixture",
    remote: false, available: true, protocolCompatible: true, contextWindow: 16_384, capabilities: [],
  }],
  destinations: [{ provider: "scripted", destination: "memory" }],
  localOnly: true,
};
const runtime = createOrchestrator({
  consumerId: "documents-smoke",
  registry,
  journal,
  routing,
  modelFor: () => scriptedModel,
  verify({ answer, events }) {
    const time = resources.notes.match(/Tuesday at \d\d:\d\d UTC/)?.[0];
    const observed = events.some(({ type, callId, data }) => {
      if (type !== "tool-result" || !callId || !data || !("result" in data) ||
          data.target?.tool !== readDocument.name || data.target?.effect !== "read") return false;
      try {
        /** @type {unknown} */
        const result = JSON.parse(data.result);
        return result !== null && typeof result === "object" &&
          "ok" in result && result.ok === true && "id" in result && result.id === "notes" &&
          "text" in result && result.text === resources.notes;
      } catch {
        return false;
      }
    });
    return observed && time && answer.includes(time) && answer.includes("[notes]")
      ? { ok: true, evidence: { source: "notes", time } }
      : { ok: false, reason: "missing_observed_document_evidence" };
  },
});

try {
  assert.equal(typeof createEngine, "function");
  assert.equal(typeof createFileOrchestrationJournal, "function");
  assert.equal(selectAgentModel({ ...routing, contextTokens: 1024 }).status, "selected");
  assert.deepEqual(registry.list(), []);
  /** @type {import("vain/runtime/v1").OrchestrationEvent[]} */
  const events = [];
  const run = runtime.run({
    objective: "Summarize the agreed maintenance window.",
    acceptance, mode: "direct", resources, tools: [readDocument],
    onEvent: event => events.push(event),
  });
  const result = await run.result;
  assert.equal(result.status, "completed", result.reason);
  assert.deepEqual(Object.values(result.tasks).map(task => task.evidence?.value), [
    { source: "notes", time: "Tuesday at 09:00 UTC" },
  ]);
  assert.ok(events.some(event => event.type === "turn"));
  assert.equal((await runtime.status(run.runId))?.status, "completed");
  const key = { consumerId: result.consumerId, runId: run.runId };
  const committed = await journal.read(key);
  assert.equal(committed?.value.status, "completed");
  assert.ok(committed);
  await assert.rejects(journal.commit(key, null, committed.value), JournalConflictError);
  assert.deepEqual(registry.list(), []);
  console.log(report);
} finally {
  runtime.close();
  registry.close();
}
