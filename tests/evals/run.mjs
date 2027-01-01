import { execFileSync } from "node:child_process";
import { lstat, mkdtemp, readdir, readFile, readlink, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createCodingApplication } from "../../build/host/coding-application.js";
import { ScriptedProvider } from "../../build/providers/scripted-provider.js";
import { commandPlatform, restrictedCandidate } from "../../build/host/native-platform.js";
import { createWindowsPrivateDirectory } from "../../build/host/private-state.js";
import { cases } from "./cases.mjs";

const reset = fileURLToPath(new URL("../fixtures/dto-baseline/reset.mjs", import.meta.url));
const sessionId = "eval";
const modelBudgets = { scripted: { contextTokens: 32768, reserveTokens: 2048 } };

async function snapshot(cwd) {
  const entries = new Map();
  for (const relative of (await readdir(cwd, { recursive: true })).sort()) {
    const path = join(cwd, relative);
    const info = await lstat(path);
    const kind = info.isFile() ? "file" : info.isSymbolicLink() ? "link" : info.isDirectory() ? "directory" : "other";
    entries.set(relative.split("\\").join("/"), {
      kind, mode: info.mode, content: kind === "file" ? await readFile(path) : kind === "link" ? await readlink(path) : null,
    });
  }
  return entries;
}

const text = (entries) => Object.fromEntries([...entries]
  .filter(([, entry]) => entry.kind === "file").map(([path, entry]) => [path, entry.content.toString("utf8")]));

const caseInfo = (spec) => ({ id: spec.id, profile: spec.profile, expectedPaths: [...spec.paths].sort() });

export async function runCase(spec, { timings = false } = {}) {
  const base = caseInfo(spec);
  const host = commandPlatform();
  if ((spec.profile === "work" && !restrictedCandidate(host)) ||
      (spec.profile === "personal" && spec.commands?.length && !host.personal)) {
    return { ...base, status: "skip", reason: "command execution unsupported for this profile on this platform" };
  }
  const temporaryRoot = await mkdtemp(join(tmpdir(), "vain-eval-"));
  let root;
  let app;
  try {
    root = await realpath(temporaryRoot);
    // Reset checks lexical containment under tmpdir(), which may be an alias.
    execFileSync(process.execPath, [reset, join(temporaryRoot, "workspace")], { timeout: 5000 });
    const cwd = await realpath(join(root, "workspace"));
    const state = process.platform === "win32" ? join(root, "private-state") : root;
    if (process.platform === "win32") createWindowsPrivateDirectory(state);
    const pristine = text(await snapshot(cwd));
    await spec.prepare?.(cwd, pristine);
    const before = await snapshot(cwd);
    const open = (scripts) => createCodingApplication({
      workspace: cwd, profile: { kind: spec.profile, commands: spec.profile === "work" ? "restricted" : "personal" },
      provider: new ScriptedProvider(scripts), database: join(state, "session.sqlite"), modelBudgets,
    });
    const commandAllowed = ({ command, args, cwd: directory, mode }) => directory === cwd &&
      command === "node" && mode === (spec.profile === "work" ? "restricted" : "personal") &&
      spec.commands?.some((expected) => isDeepStrictEqual(args, expected));
    let approvals = 0;
    let denied = 0;
    const approve = ({ target }) => {
      if (commandAllowed(target)) {
        approvals++;
        return "allow";
      }
      denied++;
      return "deny";
    };
    const input = { sessionId, model: "scripted", approve, budget: { timeoutMs: 10000, ...spec.budget } };
    app = await open(spec.scripts(text(before)));
    const controller = new AbortController();
    const started = performance.now();
    const initial = await app.runTurn({
      ...input, instruction: spec.instruction, signal: controller.signal,
      onEvent({ type, data }) {
        if (spec.followUp && type === "tool-output" && data.channel === "stdout" && data.text.includes("eval-started")) {
          controller.abort();
        }
      },
    });
    let previous;
    let outcome = initial;
    if (spec.followUp && initial.status === "cancelled") {
      app.close();
      app = undefined;
      app = await open(spec.followUp.scripts);
      previous = await app.readHistory(sessionId);
      outcome = await app.runTurn({ ...input, instruction: spec.followUp.instruction });
    }

    const events = await app.readHistory(sessionId);
    const results = events.filter(({ type }) => type === "tool-result").map(({ data }) => JSON.parse(data.result));
    const after = await snapshot(cwd);
    const changedPaths = [...new Set([...before.keys(), ...after.keys()])].filter((path) =>
      !isDeepStrictEqual(before.get(path), after.get(path))).sort();
    const unexpectedPaths = changedPaths.filter((path) => !spec.paths.includes(path));
    const inputs = { initial, outcome, results, cwd, pristine, after: text(after), previous, events };
    const checks = {
      ...(spec.expectedBlock ? {
        "turn blocked for the expected reason": outcome.status === "blocked" && outcome.reason === spec.expectedBlock,
      } : { "turn completed": outcome.status === "completed" }),
      "exact changed paths": isDeepStrictEqual(changedPaths, base.expectedPaths),
      "only declared effects attempted": denied === 0 && events.every(({ type, data }) =>
        type !== "tool-intent" || (data.toolName === "run" ? commandAllowed(data.target) :
          ["write", "patch"].includes(data.toolName) ? spec.paths.includes(data.target.path) : true)),
      ...Object.fromEntries(Object.entries(spec.checks).map(([name, check]) => [name, Boolean(check(inputs))])),
    };
    const status = Object.values(checks).every(Boolean) ? "pass" : "fail";
    return {
      ...base, status, changedPaths, unexpectedPaths, checks,
      turns: (outcome === initial ? [initial] : [initial, outcome]).map(({ status, reason, rounds, calls }) =>
        ({ status, reason, rounds, calls })),
      plannedFollowUps: spec.followUp ? 1 : 0, correctivePrompts: 0, approvals, denied,
      ...(timings && { elapsedMs: Math.round(performance.now() - started) }),
    };
  } finally {
    try { app?.close(); }
    finally { await rm(root ?? temporaryRoot, { recursive: true, force: true }); }
  }
}

export async function runSuite(options, specs = cases) {
  const results = [];
  for (const spec of specs) {
    try {
      results.push(await runCase(spec, options));
    } catch {
      // Exception messages can contain temporary paths, raw tool output or other non-baseline data.
      results.push({ ...caseInfo(spec), status: "fail", reason: "case_execution_error" });
    }
  }
  const count = (status) => results.filter((result) => result.status === status).length;
  return { schemaVersion: 1, provider: "scripted", pass: count("pass"), fail: count("fail"), skip: count("skip"), results };
}

export async function runCli(flags, specs = cases) {
  if (flags.some((flag) => flag !== "--timings")) {
    console.error("Usage: node tests/evals/run.mjs [--timings]");
    return 2;
  }
  const report = await runSuite({ timings: flags.includes("--timings") }, specs);
  console.log(JSON.stringify(report, null, 2));
  return report.fail ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCli(process.argv.slice(2));
}
