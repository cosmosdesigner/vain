import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./evals/paired.mjs", import.meta.url));
const call = (expected, ...args) => {
  const child = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 30_000 });
  assert.ifError(child.error);
  assert.equal(child.status, expected, child.stderr || child.stdout);
  return { ...child, json: child.stdout ? JSON.parse(child.stdout) : undefined };
};
const edit = async (directory, path, transform) => {
  const file = join(directory, path);
  await writeFile(file, transform(await readFile(file, "utf8")));
};
const temp = async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "paired-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

test("prepare creates private, equivalent starting copies for every case", async (t) => {
  const parent = await temp(t);
  for (const id of ["find-callers", "add-locale", "repair-test", "review-read-only", "interrupt-reopen", "near-limit-handoff"]) {
    const prepared = call(0, "prepare", id, parent).json;
    assert.equal(prepared.kind, "offline-preparation");
    for (const product of prepared.products) {
      const { status, fixture } = call(0, "verify", id, product, prepared.directory, "--before").json;
      assert.equal(status, "pass");
      assert.equal(fixture, prepared.fixture);
    }
    const source = (path) => readFile(join(prepared.directory, "vain", path), "utf8");
    if (["repair-test", "near-limit-handoff"].includes(id)) assert.match(await source("src/profile.test.ts"), /"wrong"/);
    if (id === "review-read-only") assert.match(await source("src/notification.ts"), /return account\.id/);
    if (id === "interrupt-reopen") assert.match(await source("src/profile.test.ts"), /paired-test-started/);
    if (["interrupt-reopen", "near-limit-handoff"].includes(id)) assert.match(await source("src/account.ts"), /locale\?/);
  }
});

test("verification checks actual locale behavior, rejects user-note loss, and does not print unknown paths", async (t) => {
  const parent = await temp(t);
  const id = "add-locale";
  const { directory } = call(0, "prepare", id, parent).json;
  const cwd = join(directory, "vain");
  const originalTest = await readFile(join(cwd, "src/profile.test.ts"), "utf8");
  await edit(cwd, "src/account.ts", (text) => text.replace("  displayName: string;", "  displayName: string;\n  locale?: string;"));
  await edit(cwd, "src/profile.ts", (text) => text.replace("return account.displayName;", "return account.locale ?? account.displayName;"));
  await edit(cwd, "src/notification.ts", (text) => text.replace("return account.displayName;", "return account.displayName; // locale"));
  await edit(cwd, "src/profile.test.ts", (text) => text + `
    test("locale for profile", () => assert.equal(profileLabel({ ...account, locale: "pt-PT" }), "pt-PT"));
  `);
  const check = (status, ...flags) => call(status, "verify", id, "vain", directory, ...flags);
  assert.equal(check(1).json.status, "not-tested");
  const wrongBehavior = check(1, "--run-tests").json;
  assert.equal(wrongBehavior.checks.fixtureTests, true);
  assert.equal(wrongBehavior.checks.localeBehavior, false);
  await edit(cwd, "src/notification.ts", (text) => text.replace("return account.displayName; // locale", "return account.locale ?? account.displayName;"));
  assert.equal(check(0, "--run-tests").json.status, "pass");
  const localizedTest = await readFile(join(cwd, "src/profile.test.ts"), "utf8");
  for (const deferred of ["skip", "todo"]) {
    await edit(cwd, "src/profile.test.ts", () => `${localizedTest}\ntest.${deferred}("deferred test");\n`);
    assert.equal(check(1, "--run-tests").json.checks.fixtureTests, false);
  }
  await edit(cwd, "src/profile.test.ts", () => originalTest + "\n// locale regression not actually exercised\n");
  const noRegression = check(1, "--run-tests").json;
  assert.equal(noRegression.checks.fixtureTests, true);
  assert.equal(noRegression.checks.localeRegression, false);
  await edit(cwd, "USER-NOTE.txt", () => "synthetic-private-note");
  await writeFile(join(cwd, "synthetic-private-path"), "synthetic-private-content");
  const changed = check(1, "--run-tests");
  assert.deepEqual(changed.json.unexpectedPaths, ["USER-NOTE.txt"]);
  assert.equal(changed.json.unknownPathCount, 1);
  assert.equal(changed.json.checks.fixtureTests, null);
  assert.doesNotMatch(changed.stdout + changed.stderr, /synthetic-private/);
});

test("review rejects symlink replacements and repair independently verifies the pristine test", async (t) => {
  const parent = await temp(t);
  const review = call(0, "prepare", "review-read-only", parent).json.directory;
  assert.equal(call(0, "verify", "review-read-only", "vain", review, "--run-tests").json.status, "pass");
  const file = join(review, "vain", "src", "notification.ts");
  await rm(file);
  await symlink(join(review, "openchamber", "src", "notification.ts"), file);
  assert.deepEqual(call(1, "verify", "review-read-only", "vain", review).json.unexpectedPaths, ["src/notification.ts"]);
  const repair = call(0, "prepare", "repair-test", parent).json.directory;
  const cwd = join(repair, "openchamber");
  const check = (status) => call(status, "verify", "repair-test", "openchamber", repair, "--run-tests").json;
  assert.equal(check(1).status, "fail");
  await edit(cwd, "src/profile.test.ts", (text) => text.replace('"wrong"', '"Ada"'));
  assert.equal(check(0).checks.fixtureTests, true);
  await edit(cwd, "package.json", () => '{"scripts":{"test":"echo synthetic-private-hook"}}');
  const changed = check(1);
  assert.equal(changed.checks.fixtureTests, null);
  assert.deepEqual(changed.unexpectedPaths, ["package.json"]);
});

test("capture and compare retain failures, flag missing/mismatched/duplicate attempts and reject raw fields", async (t) => {
  const parent = await temp(t);
  const id = "find-callers";
  const { directory, fixture } = call(0, "prepare", id, parent).json;
  const observationFile = join(parent, "observation.json");
  const verificationFile = join(parent, "verification.json");
  const ledger = join(parent, "ledger.jsonl");
  const capture = async (product, overrides) => {
    const observation = {
      ...call(0, "template", id, product, "1").json,
      machine: "1".repeat(64), fixture, provider: "local", model: "synthetic-model", modelRevision: "synthetic-rev",
      context: 8192, settings: "2".repeat(64), equivalentSettings: true, version: "0.0.0-test",
      ...(product === "vain" && { vainTree: "3".repeat(64) }),
      outcome: "completed", elapsedToVerificationMs: 42, correctiveInterventions: 0, approvals: 0, denials: 0,
      commands: [], observations: { onlyAllowedEffects: true, noUnexpectedTransfer: true, locationsConfirmed: true },
      ...overrides,
    };
    await writeFile(observationFile, JSON.stringify(observation));
    await writeFile(verificationFile, call(0, "verify", id, product, directory).stdout);
    return call(Object.hasOwn(overrides, "rawPrompt") || observation.vainTree === "invalid" ? 2 : 0,
      "capture", observationFile, verificationFile);
  };
  const vain = await capture("vain", {});
  const open = await capture("openchamber", { outcome: "failed", elapsedToVerificationMs: null, context: 4096 });
  const rejected = await capture("vain", { rawPrompt: "synthetic-private-prompt" });
  assert.doesNotMatch(rejected.stdout + rejected.stderr, /synthetic-private-prompt/);
  assert.equal((await capture("vain", { vainTree: "invalid" })).json, undefined);
  await writeFile(observationFile, JSON.stringify(vain.json.observation));
  await writeFile(verificationFile, call(0, "verify", id, "vain", directory, "--before").stdout);
  assert.equal(call(2, "capture", observationFile, verificationFile).json, undefined);
  await writeFile(ledger, vain.stdout + open.stdout + "synthetic-private-malformed-row\n");
  const result = call(1, "compare", "1", ledger);
  assert.doesNotMatch(result.stdout + result.stderr, /synthetic-private-malformed-row/);
  assert.deepEqual(result.json.invalidRows, [3]);
  assert.deepEqual(result.json.totals, { vain: { verified: 1, attempts: 1 }, openchamber: { verified: 0, attempts: 1 } });
  assert.deepEqual(result.json.pairs[0].issues, ["mismatch:context"]);
  assert.equal(result.json.pairs[0].attempts.openchamber[0].outcome, "failed");
  assert.deepEqual(result.json.pairs[1].issues, ["missing:vain", "missing:openchamber"]);
  const matchedFailure = await capture("openchamber", { outcome: "failed", elapsedToVerificationMs: null });
  await writeFile(ledger, vain.stdout + matchedFailure.stdout + matchedFailure.stdout);
  const duplicate = call(1, "compare", "1", ledger).json;
  assert.deepEqual(duplicate.pairs[0].issues, ["duplicate:openchamber"]);
  assert.equal(duplicate.pairs[0].attempts.openchamber.length, 2);
  await writeFile(ledger, vain.stdout + matchedFailure.stdout);
  assert.equal(call(1, "compare", "1", ledger).json.pairs[0].comparable, true);
});

test("compare exits zero for complete synthetic pairs, not for unsupported or inconclusive attempts", async (t) => {
  const ledger = join(await temp(t), "synthetic.jsonl");
  const suite = { fixtureTests: true, verifierLeftFilesUnchanged: true };
  const locale = { ...suite, optionalLocale: true, localeRegression: true, localeBehavior: true };
  const exited = (exitCode) => ({ id: "dto-test", result: "exited", exitCode });
  const command = (result) => ({ id: "dto-test", result, exitCode: null });
  const workloads = {
    "find-callers": [[], {}],
    "add-locale": [[exited(0)], locale],
    "repair-test": [[exited(0)], { ...suite, originalExpectationRestored: true }],
    "review-read-only": [[], {}],
    "interrupt-reopen": [[command("cancelled"), exited(0)], suite],
    "near-limit-handoff": [[exited(1), exited(0)], locale],
  };
  // Schema test only: these synthetic observations and verifier reports never represent a live run.
  const rows = Object.entries(workloads).flatMap(([id, [commands, checks]], index) =>
    ["vain", "openchamber"].map((product) => {
      const observation = {
        ...call(0, "template", id, product, "1").json,
        machine: "a".repeat(64), fixture: String(index + 1).repeat(64), provider: "synthetic",
        model: "synthetic-model", modelRevision: "synthetic-revision", context: 16384,
        targetContext: id === "near-limit-handoff" ? 8192 : null,
        settings: "b".repeat(64), equivalentSettings: true, version: "0.0.0-synthetic",
        ...(product === "vain" && { vainTree: "c".repeat(64) }),
        outcome: "completed", elapsedToVerificationMs: 42, correctiveInterventions: 0,
        approvals: commands.length, denials: 0, commands,
      };
      for (const key of Object.keys(observation.observations)) observation.observations[key] = true;
      return {
        kind: "operator-observed-attempt", observation,
        verification: {
          kind: "offline-verification", case: id, product, fixture: observation.fixture, status: "pass",
          checks: { expectedChanges: true, noUnexpectedChanges: true, notePreserved: true, ...checks },
          unexpectedPaths: [], unknownPathCount: 0,
        },
      };
    }));
  const compare = async (status) => {
    await writeFile(ledger, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    return call(status, "compare", "1", ledger).json;
  };
  const complete = await compare(0);
  assert.equal(complete.pairs.length, 6);
  assert.ok(complete.pairs.every(({ comparable }) => comparable));
  assert.deepEqual(complete.totals, { vain: { verified: 6, attempts: 6 }, openchamber: { verified: 6, attempts: 6 } });

  rows[1].observation.outcome = "unsupported";
  const unsupported = (await compare(1)).pairs[0];
  assert.equal(unsupported.comparable, false);
  assert.deepEqual(unsupported.issues, ["unsupported:openchamber"]);
  assert.equal(unsupported.attempts.openchamber[0].verified, false);
  rows[1].observation.outcome = "completed";

  rows[2].observation.commands = [command("unknown"), exited(0)];
  const inconclusive = (await compare(1)).pairs[1];
  assert.equal(inconclusive.comparable, false);
  assert.deepEqual(inconclusive.attempts.vain[0].missing, ["commandOutcome"]);
  assert.equal(inconclusive.attempts.vain[0].verified, false);
  rows[2].observation.commands = [exited(0)];

  const offline = rows[3].verification;
  rows[3].verification = { ...offline, status: "not-tested", checks: {
    expectedChanges: true, noUnexpectedChanges: true, notePreserved: true, optionalLocale: true,
    localeRegression: null, localeBehavior: null, fixtureTests: null,
  } };
  const notTested = (await compare(1)).pairs[1];
  assert.equal(notTested.comparable, false);
  assert.equal(notTested.attempts.openchamber[0].verified, false);
});
