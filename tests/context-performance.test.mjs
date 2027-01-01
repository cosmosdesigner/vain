import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { buildContext, contextCost } from "../build/core/session-context.js";

const reserve = 1024;
const tools = [{ name: "read", description: "Read a file.", inputSchema: { type: "object" } }];
const omission = "Identical earlier inspections omitted; full history remains local.";
const guidance = (text) => `User guidance for this turn:\n${text}`;
const user = (content) => ({ role: "user", content });
const assistant = (content) => ({ role: "assistant", content });
const requestBytes = (request) => Buffer.byteLength(JSON.stringify(request)) +
  128 + 32 * (request.messages.length + request.tools.length);
const render = (events, contextTokens = 65536, chatOnly = false) =>
  buildContext("fixture", tools, events, { contextTokens, reserveTokens: reserve }, undefined, "", chatOnly);

function journal() {
  const events = [];
  const emit = (turnId, type, data, callId) => {
    const event = { id: `e-${events.length}`, sessionId: "context-fixture", turnId, type, data, callId };
    events.push(event);
    return event;
  };
  const start = (turnId, instruction, extra) => emit(turnId, "start",
    { instruction, provider: "scripted", model: "fixture", workspace: ".", profile: "personal", ...extra });
  const round = (turnId, n) => emit(turnId, "model-round", { round: n });
  const read = (turnId, callId, path, content) => {
    const args = JSON.stringify({ path });
    const output = JSON.stringify({ ok: true, content });
    const call = emit(turnId, "tool-call", { toolName: "read", argumentsRaw: args }, callId);
    const result = emit(turnId, "tool-result", { result: output }, callId);
    return { result, messages: pair(call, args, output, "read") };
  };
  const complete = (turnId, rounds, calls) => emit(turnId, "complete",
    { reason: "final_answer", status: "completed", rounds, calls });
  return { events, emit, start, round, read, complete };
}

function pair(call, args, output, toolName) {
  const toolCallId = `call_${createHash("sha256").update(call.id).digest("hex").slice(0, 24)}`;
  return [{ role: "assistant", content: args, toolCallId, toolName }, { role: "tool", content: output, toolCallId, toolName }];
}

test("long history retains exact per-turn serialization, evidence and budget boundaries at 8K and 16K", () => {
  const { events, start, emit, round, read, complete } = journal();
  const turns = Array.from({ length: 32 }, (_, i) => {
    const id = `turn-${i}`, instruction = `Task ${i}.`, reply = `Decision ${i}. ✓`;
    const steer = i % 8 === 0 ? `Keep note ${i}.` : undefined;
    const content = `Line ${i}: ${'é"\\'.repeat(48)}`;
    start(id, instruction);
    if (steer) emit(id, "steering", { message: steer });
    round(id, 1);
    const first = read(id, "same-call-id", `note-${i}`, content);
    round(id, 2);
    const second = read(id, "same-call-id", `note-${i}`, content);
    round(id, 3);
    emit(id, "delta", { delta: reply });
    return { id, instruction, steer, first, second, reply, end: complete(id, 3, 2) };
  });
  const pristine = structuredClone(events);
  const [system] = render([]).request.messages;
  const wide = render(events);
  const medium = render(events, 16384);
  const tight = render(events, 8192);
  assert.equal(wide.checkpoint, undefined);
  assert.ok(medium.checkpoint);
  assert.ok(tight.checkpoint);
  assert.ok(wide.evidence.retainedPairs > medium.evidence.retainedPairs);
  assert.ok(medium.evidence.retainedPairs > tight.evidence.retainedPairs);
  assert.deepEqual(tight.evidence, { retainedPairs: 0, duplicateGroups: 0, checkpointResults: 64 });
  assert.equal(tight.checkpoint.through, turns.at(-1).second.result.id);

  const verify = (built, contextTokens) => {
    const prefix = events.findIndex(({ id }) => id === built.checkpoint?.through);
    const compactedSystem = prefix >= 0
      ? { ...system, content: `${system.content}\nHistory compacted; originals remain local.` } : system;
    const checkpointTurns = {};
    const pins = [compactedSystem];
    const expected = [compactedSystem];
    let checkpointResults = 0, retainedPairs = 0, duplicateGroups = 0;
    for (const { id, instruction, steer, first, second, reply, end } of turns) {
      const prompt = user(instruction);
      expected.push(prompt);
      pins.push(prompt);
      if (events.indexOf(first.result) > prefix) {
        expected.push(user(omission));
        duplicateGroups++;
      } else checkpointResults++;
      if (events.indexOf(second.result) > prefix) {
        expected.push(...second.messages);
        retainedPairs++;
      } else {
        checkpointResults++;
        checkpointTurns[id] = { replies: events.indexOf(end) <= prefix ? [reply] : [], edits: [], checks: [] };
      }
      expected.push(assistant(reply));
      if (steer) {
        const message = user(guidance(steer));
        expected.push(message);
        pins.push(message);
      }
    }
    const expectedRequest = { model: "fixture", tools, messages: expected };
    assert.equal(JSON.stringify(built.request), JSON.stringify(expectedRequest));
    assert.deepEqual(built.evidence, { retainedPairs, duplicateGroups, checkpointResults });
    if (built.checkpoint) {
      assert.ok(turns.some(({ second, end }) => [second.result.id, end.id].includes(built.checkpoint.through)));
      assert.equal(built.checkpoint.summary, JSON.stringify({ turns: checkpointTurns }));
    }
    const total = requestBytes(expectedRequest);
    assert.equal(contextCost(built.request), total);
    const toolsCost = Buffer.byteLength(`,"tools":${JSON.stringify(tools)}`) + 32;
    const instructions = pins.reduce((cost, message) => cost + Buffer.byteLength(JSON.stringify(message)) + 32, 0);
    assert.deepEqual(built.estimate, { total, tools: toolsCost, instructions, history: total - toolsCost - instructions });
    assert.ok(total <= contextTokens - reserve);
  };
  verify(wide, 65536);
  verify(medium, 16384);
  verify(tight, 8192);

  // Keep the 8K budget and the same long history. Resize only the last turn's
  // identical reads so retaining the newest pair uses the last available byte.
  const last = turns.at(-1);
  const [call, result] = last.second.messages;
  const output = (size) => JSON.stringify({ ok: true, content: "x".repeat(size) });
  const requestWithPair = (size) => ({
    ...tight.request,
    messages: [
      ...tight.request.messages.slice(0, -1), user(omission), call, { ...result, content: output(size) }, assistant(last.reply),
    ],
  });
  const padding = 8192 - reserve - requestBytes(requestWithPair(0));
  assert.ok(padding > 0, "the last pair must fit with a short result");
  const resizeLastReads = (size) => events.map((event) => event === last.first.result || event === last.second.result
    ? { ...event, data: { result: output(size) } } : event);
  const exact8K = render(resizeLastReads(padding), 8192);
  assert.equal(JSON.stringify(exact8K.request), JSON.stringify(requestWithPair(padding)));
  assert.equal(contextCost(exact8K.request), 8192 - reserve);
  assert.equal(exact8K.estimate.total + reserve, 8192);
  assert.deepEqual(exact8K.evidence, { retainedPairs: 1, duplicateGroups: 1, checkpointResults: 62 });
  // The cut is after the penultimate turn's read group, not its separate
  // reply group. That reply remains live; only earlier replies are folded.
  const penultimate = turns.at(-2);
  const previousTurns = Object.fromEntries(turns.slice(0, -1).map(({ id, reply }) => [
    id, { replies: id === penultimate.id ? [] : [reply], edits: [], checks: [] },
  ]));
  assert.deepEqual(exact8K.checkpoint, {
    through: penultimate.second.result.id, summary: JSON.stringify({ turns: previousTurns }),
  });
  assert.equal(requestBytes(requestWithPair(padding + 1)) + reserve, 8193);
  const overflow = render(resizeLastReads(padding + 1), 8192);
  assert.deepEqual(overflow, tight);
  verify(overflow, 8192);

  const boundary = wide.estimate.total + reserve;
  assert.deepEqual(render(events, boundary), wide);
  const below = render(events, boundary - 1);
  assert.equal(below.checkpoint.through, turns[0].second.result.id);
  verify(below, boundary - 1);

  const reopened = JSON.parse(JSON.stringify([...events, { id: "saved-16k", type: "compaction",
    sessionId: "context-fixture", turnId: turns.at(-1).id, data: medium.checkpoint }]));
  assert.deepEqual(render(reopened, 16384), { ...medium, checkpoint: undefined });
  assert.deepEqual(render(reopened, 8192), tight);
  reopened.push({ id: "saved-8k", type: "compaction", sessionId: "context-fixture", turnId: turns.at(-1).id,
    data: tight.checkpoint });
  assert.deepEqual(render(reopened, 8192), { ...tight, checkpoint: undefined });
  assert.deepEqual(events, pristine);
});

test("duplicate groups do not cross commands, add-ons or turns; batched results follow call order", () => {
  const { events, emit, start, round, read, complete } = journal();
  start("first", "Inspect fixtures.");
  round("first", 1);
  read("first", "older", "note", "same");
  round("first", 2);
  const before = read("first", "newer", "note", "same");
  round("first", 3);
  const command = '{"command":"fixture","args":[]}';
  const check = '{"ok":false,"exitCode":1}';
  const addonArgs = '{"path":"note"}';
  const addonResult = '{"ok":true,"count":1}';
  const run = emit("first", "tool-call", { toolName: "run", argumentsRaw: command }, "run");
  const batched = read("first", "batched", "note", "same");
  emit("first", "tool-result", { result: check }, "run");
  round("first", 4);
  const between = read("first", "middle", "note", "same");
  round("first", 5);
  const addonOnly = emit("first", "tool-call", { toolName: "line_count", argumentsRaw: addonArgs }, "addon");
  emit("first", "tool-result", { result: addonResult }, "addon");
  round("first", 6);
  const after = read("first", "after", "note", "same");
  complete("first", 6, 7);
  start("second", "Inspect another turn.");
  round("second", 1);
  const next = read("second", "other-turn", "note", "same");
  const [runCall, runResult] = pair(run, command, '{"ok":false,"exitCode":1,"cwd":"."}', "run");
  const [batchCall, batchResult] = batched.messages;
  const built = render(events, 16384);
  assert.deepEqual(built.request.messages.slice(1), [
    user("Inspect fixtures."), user(omission), ...before.messages, runCall, batchCall, runResult, batchResult,
    ...between.messages, ...pair(addonOnly, addonArgs, addonResult, "line_count"), ...after.messages,
    user("Inspect another turn."), ...next.messages,
  ]);
  assert.deepEqual(built.evidence, { retainedPairs: 7, duplicateGroups: 1, checkpointResults: 0 });
});

test("reopened handoff keeps the exact historical sample boundary and never adds a chat-only sample", () => {
  const { events, emit, start, round, read, complete } = journal();
  start("source", "Inspect both notes.");
  round("source", 1);
  const short = read("source", "short", "short", "chosen evidence");
  const large = read("source", "large", "large", "é".repeat(4500));
  const end = complete("source", 1, 2);
  start("destination", "Continue locally.", { handoffFrom: { provider: "scripted", model: "fixture" } });
  emit("destination", "steering", { message: "Keep both notes." });

  // Both reads are in the same model round and must be compacted together.
  const wide = render(events, 16384);
  const [shortCall, shortResult] = short.messages;
  const [largeCall, largeResult] = large.messages;
  assert.deepEqual(wide.request.messages.slice(1), [
    user("Inspect both notes."), shortCall, largeCall, shortResult, largeResult,
    user("Continue locally."), user(guidance("Keep both notes.")),
  ]);
  const tight = render(events, 8192);
  assert.deepEqual(tight.checkpoint, { through: end.id, summary: '{"turns":{"source":{"replies":[],"edits":[],"checks":[]}}}' });
  assert.deepEqual(tight.request.messages.slice(1), [
    user("Inspect both notes."), ...short.messages, user("Continue locally."), user(guidance("Keep both notes.")),
  ]);
  assert.deepEqual(tight.evidence, { retainedPairs: 1, duplicateGroups: 0, checkpointResults: 2 });
  const boundary = tight.estimate.total + reserve;
  assert.deepEqual(render(events, boundary), tight);
  const below = render(events, boundary - 1);
  assert.deepEqual(below.request.messages.slice(1), [
    user("Inspect both notes."), user("Continue locally."), user(guidance("Keep both notes.")),
  ]);
  assert.deepEqual(below.evidence, { retainedPairs: 0, duplicateGroups: 0, checkpointResults: 2 });
  assert.deepEqual(render(events, below.estimate.total + reserve), below);
  assert.equal(render(events, below.estimate.total + reserve - 1), undefined);

  const reopened = JSON.parse(JSON.stringify([...events, { id: "saved", turnId: "destination", type: "compaction",
    sessionId: "context-fixture", data: tight.checkpoint }]));
  assert.deepEqual(render(reopened, boundary), { ...tight, checkpoint: undefined });
  assert.deepEqual(render(reopened, boundary - 1), { ...below, checkpoint: undefined });
  assert.deepEqual(render(reopened, 16384, true).evidence, below.evidence);
});
