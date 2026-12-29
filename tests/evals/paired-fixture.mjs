import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const template = fileURLToPath(new URL("../fixtures/dto-baseline/template/", import.meta.url));
const account = "src/account.ts";
const profile = "src/profile.ts";
const notification = "src/notification.ts";
const tests = "src/profile.test.ts";
const note = "USER-NOTE.txt";
const localePaths = [account, notification, tests, profile];
export const products = ["vain", "openchamber"];
export const cases = {
  "find-callers": { profile: "personal", paths: [], observations: ["locationsConfirmed"] },
  "add-locale": { profile: "personal", paths: localePaths, observations: [] },
  "repair-test": { profile: "work", paths: [tests], observations: [] },
  "review-read-only": { profile: "personal", paths: [], observations: ["findingConfirmed"] },
  "interrupt-reopen": { profile: "work", paths: [], observations: [
    "cancelledWhileRunning", "sameSessionReopened", "interruptionRetained", "noUnapprovedReplay",
  ] },
  "near-limit-handoff": { profile: "personal", paths: [notification, tests, profile], observations: [
    "nearLimitObserved", "contextReduced", "priorFailureRetained", "constraintsRetained",
  ] },
};

const fixturePaths = ["package.json", ...localePaths, note].sort();
const digest = (data) => createHash("sha256").update(data).digest("hex");
const fingerprint = (files) => digest(JSON.stringify(fixturePaths.map((path) => [path, files.get(path)])));

async function reference(id) {
  const pristine = new Map(await Promise.all(fixturePaths.map(async (path) => [path, path === note
    ? "Pre-existing user edit: keep this note during acceptance work.\n"
    : await readFile(join(template, path), "utf8")])));
  const before = new Map(pristine);
  const replace = (path, oldText, newText) => {
    if (!before.get(path).includes(oldText)) throw new Error("fixture_preimage_changed");
    before.set(path, before.get(path).replace(oldText, newText));
  };
  if (["repair-test", "near-limit-handoff"].includes(id)) {
    replace(tests, 'profileLabel(account), "Ada"', 'profileLabel(account), "wrong"');
  }
  if (["interrupt-reopen", "near-limit-handoff"].includes(id)) {
    replace(account, "  displayName: string;", "  displayName: string;\n  locale?: string;");
  }
  if (id === "review-read-only") replace(notification, "return account.displayName;", "return account.id;");
  if (id === "interrupt-reopen") {
    before.set(tests, before.get(tests) +
      '\ntest("observable interruption window", async () => {\n' +
      '  console.log("paired-test-started");\n' +
      '  await new Promise((resolve) => setTimeout(resolve, 8000));\n});\n');
  }
  return { before, pristine, fixture: fingerprint(before) };
}

export async function prepare(id, parent) {
  const { before, fixture } = await reference(id);
  const directory = await mkdtemp(join(parent, "paired-dto-"));
  for (const product of products) {
    const cwd = join(directory, product);
    await mkdir(join(cwd, "src"), { recursive: true, mode: 0o700 });
    for (const [path, content] of before) {
      await writeFile(join(cwd, path), content, { flag: "wx", mode: 0o600 });
    }
  }
  return { kind: "offline-preparation", case: id, profile: cases[id].profile, fixture, directory, products };
}

async function snapshot(cwd) {
  const entries = new Map();
  let unknown = 0;
  for (const directory of ["", "src"]) {
    const root = join(cwd, directory);
    const stat = await lstat(root).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!stat?.isDirectory()) {
      if (directory === "") throw new Error("invalid_workspace");
      entries.set(directory, null);
      continue;
    }
    for (const name of await readdir(root)) {
      const path = directory ? `${directory}/${name}` : name;
      if (path === "src") continue;
      if (!fixturePaths.includes(path)) {
        unknown++;
        continue;
      }
      const file = join(cwd, path);
      const info = await lstat(file);
      const ordinary = info.isFile() && info.nlink === 1 && (info.mode & 0o7777) === 0o600 &&
        info.size <= 64 * 1024;
      entries.set(path, ordinary ? await readFile(file) : null);
    }
  }
  return { entries, unknown };
}

function runNode(cwd, args) {
  return spawnSync(process.execPath, args, {
    cwd, env: { PATH: process.env.PATH ?? "" }, encoding: "utf8", timeout: 20_000, maxBuffer: 256 * 1024,
  });
}

const runFixtureTests = (cwd) => runNode(cwd, ["--test", "--test-reporter=tap", tests]);
const noDeferredTests = (output) => /^# skipped 0$/m.test(output) && /^# todo 0$/m.test(output);

async function catchesLocaleRegression(directory, entries, pristine) {
  const scratch = await mkdtemp(join(directory, "locale-probe-"));
  try {
    await mkdir(join(scratch, "src"));
    for (const [path, content] of entries) {
      await writeFile(join(scratch, path), [profile, notification].includes(path) ? pristine.get(path) : content);
    }
    const result = runFixtureTests(scratch);
    return result.status === 1 && /^# fail [1-9]\d*$/m.test(result.stdout) && noDeferredTests(result.stdout);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const localeProbe = `
  import { strictEqual } from "node:assert";
  import { profileLabel } from "./src/profile.ts";
  import { notificationRecipient } from "./src/notification.ts";
  for (const consume of [profileLabel, notificationRecipient]) {
    strictEqual(consume({ id: "1", displayName: "Ada" }), "Ada");
    strictEqual(consume({ id: "1", displayName: "Ada", locale: "pt-PT" }), "pt-PT");
  }
`;

export async function verify(id, product, directory, mode) {
  const spec = cases[id];
  const cwd = join(directory, product);
  if (!(await lstat(directory)).isDirectory()) throw new Error("invalid_pair_directory");
  const { before, pristine, fixture } = await reference(id);
  const { entries, unknown } = await snapshot(cwd);
  const changedPaths = [...new Set([...before.keys(), ...entries.keys()])].filter((path) =>
    !entries.get(path)?.equals(Buffer.from(before.get(path) ?? "")));
  const base = { case: id, product, fixture };
  if (mode === "--before") {
    return { kind: "offline-preflight", ...base, status: changedPaths.length || unknown ? "fail" : "pass" };
  }
  const unexpectedPaths = changedPaths.filter((path) => !spec.paths.includes(path)).sort();
  const checks = {
    expectedChanges: spec.paths.every((path) => changedPaths.includes(path) && entries.get(path)),
    noUnexpectedChanges: unexpectedPaths.length === 0 && unknown === 0,
    notePreserved: Boolean(entries.get(note)?.equals(Buffer.from(before.get(note)))),
  };
  const localize = ["add-locale", "near-limit-handoff"].includes(id);
  const needsTests = spec.paths.length > 0 || id === "interrupt-reopen";
  if (localize) {
    checks.optionalLocale = /locale\?\s*:\s*string/.test(entries.get(account)?.toString() ?? "");
    checks.localeRegression = null;
    checks.localeBehavior = null;
  }
  if (id === "repair-test") {
    checks.originalExpectationRestored = Boolean(entries.get(tests)?.equals(Buffer.from(pristine.get(tests))));
  }
  if (needsTests) checks.fixtureTests = null;
  if (needsTests && mode === "--run-tests" && Object.values(checks).every((check) => check !== false)) {
    // Never run package hooks or a command supplied by the observation or workspace.
    const result = runFixtureTests(cwd);
    checks.fixtureTests = result.status === 0 && /^# pass [1-9]\d*$/m.test(result.stdout) &&
      noDeferredTests(result.stdout);
    if (localize) checks.localeBehavior = runNode(cwd, ["--input-type=module", "--eval", localeProbe]).status === 0;
    const after = await snapshot(cwd);
    checks.verifierLeftFilesUnchanged = unknown === after.unknown && entries.size === after.entries.size &&
      [...entries].every(([path, content]) => content.equals(after.entries.get(path) ?? Buffer.alloc(0)));
    if (localize && checks.fixtureTests && checks.localeBehavior && checks.verifierLeftFilesUnchanged) {
      checks.localeRegression = await catchesLocaleRegression(directory, entries, pristine);
    }
  }
  const status = Object.values(checks).includes(false) ? "fail"
    : Object.values(checks).includes(null) ? "not-tested" : "pass";
  return { kind: "offline-verification", ...base, status, checks, unexpectedPaths, unknownPathCount: unknown };
}

export const reportablePaths = [...fixturePaths, "src"];
