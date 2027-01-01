import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const [artifact = "build/core/session-context.js", count = "5", ...extra] = process.argv.slice(2);
const iterations = Number(count);
if (extra.length || !Number.isSafeInteger(iterations) || iterations < 1) {
  throw new Error("Usage: node tests/evals/context-benchmark.mjs [session-context.js] [iterations]");
}
const { buildContext } = await import(pathToFileURL(resolve(artifact)).href);

function history(duplicates) {
  const events = [];
  for (let turn = 0; turn < 64; turn++) {
    const turnId = `turn-${turn}`;
    const emit = (type, data, callId) => events.push({ id: `e-${events.length}`, sessionId: "benchmark", turnId, type, data, callId });
    emit("start", { instruction: `Inspect note ${turn}.`, provider: "scripted", model: "fixture", workspace: ".", profile: "personal" });
    if (turn % 8 === 0) emit("steering", { message: `Keep note ${turn}.` });
    for (let round = 1; round <= 4; round++) {
      const file = duplicates && round === 2 ? 1 : round;
      const path = `note-${turn}-${file}.txt`;
      emit("model-round", { round });
      emit("tool-call", { toolName: "read", argumentsRaw: JSON.stringify({ path }) }, `call-${round}`);
      emit("tool-result", { result: JSON.stringify({ ok: true, path, content: "Synthetic fixture line.\n".repeat(18) }) }, `call-${round}`);
    }
    emit("complete", { reason: "final_answer", status: "completed", rounds: 4, calls: 4 });
  }
  return events;
}

const tools = [{ name: "read", description: "Read a synthetic file.", inputSchema: { type: "object" } }];
const run = (events, contextTokens) => buildContext("fixture", tools, events, { contextTokens, reserveTokens: 1024 });
const distinct = history(false);
const duplicates = history(true);
const saved = run(duplicates, 16384);
if (!saved?.checkpoint) throw new Error("The reopen fixture did not produce a checkpoint");
const reopened = JSON.parse(JSON.stringify([...duplicates, {
  id: "saved-16k", sessionId: "benchmark", turnId: duplicates.at(-1).turnId, type: "compaction", data: saved.checkpoint,
}]));

const warmups = 2;
const cases = [];
for (const [name, events, budget] of [
  ["wide-duplicates", duplicates, 262144],
  ["compact-16k-duplicates", duplicates, 16384],
  ["compact-8k-distinct", distinct, 8192],
  ["reopen-16k-then-compact-8k", reopened, 8192],
]) {
  for (let i = 0; i < warmups; i++) run(events, budget);
  const milliseconds = [];
  let fingerprint, estimate, evidence;
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    const result = run(events, budget);
    milliseconds.push(performance.now() - start);
    if (!result) throw new Error(`Unexpected budget failure: ${name}`);
    const digest = createHash("sha256").update(JSON.stringify(result)).digest("hex");
    if (fingerprint && digest !== fingerprint) throw new Error(`Non-deterministic context: ${name}`);
    fingerprint = digest;
    ({ estimate, evidence } = result);
  }
  const sorted = milliseconds.toSorted((a, b) => a - b);
  const medianMs = (sorted[Math.floor((iterations - 1) / 2)] + sorted[Math.floor(iterations / 2)]) / 2;
  cases.push({ name, events: events.length, budget, fingerprint, estimate, evidence, medianMs, milliseconds });
}
console.log(JSON.stringify({ node: process.version, warmups, iterations, cases }, null, 2));
