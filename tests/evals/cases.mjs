import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { changedFiles, instruction } from "../dto-acceptance.mjs";

const complete = { type: "complete" };
const batch = (...calls) => [...calls, complete];
const answer = (content) => [{ type: "delta", content }, complete];
const call = (name, args) => ({ type: "tool-call", name, argumentsRaw: JSON.stringify(args) });
const patch = (path, preimage, oldText, newText) => call("patch", {
  path, expectedHash: createHash("sha256").update(preimage).digest("hex"), oldText, newText,
});
const read = (path) => call("read", { path });
const testArgs = ["--test", "src/profile.test.ts"];
const testCall = call("run", { command: "node", args: testArgs });
const slowArgs = ["-e", "console.log('eval-started'); setTimeout(() => {}, 60000)"];
const testsPass = (cwd) => spawnSync(process.execPath, testArgs, { cwd, timeout: 5000 }).status === 0;
const consumers = ["src/profile.ts", "src/notification.ts"];
const testPath = "src/profile.test.ts";
const localizedTest = '\ntest("both consumers prefer locale", () => {\n' +
  '  const localized = { ...account, locale: "pt-PT" };\n' +
  '  assert.equal(profileLabel(localized), "pt-PT");\n' +
  '  assert.equal(notificationRecipient(localized), "pt-PT");\n});\n';
const testEvidence = ({ results }) => results.at(-1)?.exitCode === 0 &&
  results.at(-1)?.stdout?.match(/(?:#|ℹ) pass [1-9]\d*/);

export const cases = [
  {
    id: "find-callers", profile: "personal", instruction: "Where is AccountDto.displayName consumed? Don’t edit.",
    paths: [],
    scripts: () => [
      batch(call("search", { path: "src", query: "account.displayName" })),
      answer("AccountDto.displayName is used by src/profile.ts and src/notification.ts."),
    ],
    checks: {
      "answer names both consumers": ({ outcome }) => consumers.every((path) => outcome.answer.includes(path)),
      "search found both consumers": ({ results }) => consumers.every((path) =>
        JSON.stringify(results.filter(({ ok }) => ok)).includes(path)),
    },
  },
  {
    id: "add-locale", profile: "personal", instruction: instruction.replace("npm test", "node --test src/profile.test.ts"),
    paths: changedFiles, commands: [testArgs],
    scripts: (before) => [
      batch(...changedFiles.map(read)),
      batch(
        patch("src/account.ts", before["src/account.ts"], "  displayName: string;", "  displayName: string;\n  locale?: string;"),
        ...consumers.map((path) => patch(path, before[path], "return account.displayName;",
          "return account.locale ?? account.displayName;")),
        patch(testPath, before[testPath], before[testPath], before[testPath] + localizedTest),
      ),
      batch(testCall),
      answer("Added locale and verified the fallback."),
    ],
    checks: {
      "DTO declares an optional locale": ({ after }) => /locale\?\s*:\s*string/.test(after["src/account.ts"]),
      "suite contains a locale regression": ({ after }) => after[testPath]?.includes(localizedTest.trim()),
      "test passed after the edits": (run) => testEvidence(run) && changedFiles.every((path) =>
        run.results.slice(0, -1).some((result) => result.path === path && result.changed && result.verified)),
      "fixture tests pass independently": ({ cwd }) => testsPass(cwd),
      "locale and fallback pass independent assertions": ({ cwd }) => spawnSync(process.execPath, [
        "--input-type=module", "--eval", `
        import { strictEqual } from "node:assert";
        import { profileLabel } from "./src/profile.ts";
        import { notificationRecipient } from "./src/notification.ts";
        for (const consumer of [profileLabel, notificationRecipient]) {
          strictEqual(consumer({ id: "1", displayName: "Ada" }), "Ada");
          strictEqual(consumer({ id: "1", displayName: "Ada", locale: "pt-PT" }), "pt-PT");
        }
        `,
      ], { cwd, timeout: 5000 }).status === 0,
    },
  },
  {
    id: "repair-test", profile: "work", instruction: "Fix the failing account consumer test; keep all data local and do not access network.",
    paths: [testPath], commands: [testArgs],
    async prepare(cwd, pristine) {
      await writeFile(join(cwd, testPath), pristine[testPath].replace("profileLabel(account), \"Ada\"", "profileLabel(account), \"wrong\""));
    },
    scripts: (before) => [
      batch(read(testPath)),
      batch(patch(testPath, before[testPath], 'profileLabel(account), "wrong"', 'profileLabel(account), "Ada"')),
      batch(testCall),
      answer("Restored the expected display name; the test passed."),
    ],
    checks: {
      "restricted test passed": (run) => testEvidence(run) && run.results.at(-1)?.mode === "restricted",
      "repair restores original test": ({ after, pristine }) => after[testPath] === pristine[testPath],
      "fixture tests pass independently": ({ cwd }) => testsPass(cwd),
    },
  },
  {
    id: "interrupt-reopen", profile: "work",
    instruction: "Run the fixture tests, interrupt once, reopen this session and finish verification. Stay local-only.",
    paths: [], commands: [slowArgs, testArgs],
    scripts: () => [batch(call("run", { command: "node", args: slowArgs }))],
    followUp: {
      instruction: "Continue the interrupted verification with node --test src/profile.test.ts.",
      scripts: [batch(testCall), answer("The rerun passed.")],
    },
    checks: {
      "observed restricted process cancellation": ({ initial, results }) =>
        initial?.status === "cancelled" && results[0]?.code === "cancelled" && results[0]?.mode === "restricted",
      "reopened session retained cancelled turn": ({ previous }) => previous?.at(-1)?.data.status === "cancelled",
      "restricted rerun passed": (run) => testEvidence(run) && run.results.at(-1)?.mode === "restricted",
      "fixture tests pass independently": ({ cwd }) => testsPass(cwd),
    },
  },
  {
    id: "recover-exploratory-read", profile: "personal",
    instruction: "Explain where the account shape is declared. Do not edit.",
    paths: [],
    scripts: () => [
      batch(read("src/guessed-account.ts")),
      batch(read("src/account.ts")),
      answer("AccountDto is declared in src/account.ts."),
    ],
    checks: {
      "the missing read is still recorded": ({ results }) => results[0]?.code === "missing_path",
      "the alternative read provides evidence": ({ results }) => results[1]?.content?.includes("AccountDto"),
      "recovery is visible": ({ outcome }) => outcome.diagnostics?.recoveries === 1,
    },
  },
  {
    id: "stop-stagnant-inspections", profile: "personal",
    instruction: "Inspect the account shape without changing files.",
    paths: [], expectedBlock: "stagnant_inspection", budget: { maxStagnantRounds: 2 },
    scripts: () => [
      batch(read("src/account.ts")),
      batch(read("src/account.ts")),
      batch(read("src/account.ts")),
      batch(call("write", { path: "not-authorized.txt", content: "Unexpected\n" })),
    ],
    checks: {
      "repeated inspections are counted": ({ outcome }) => outcome.diagnostics?.repeatedInspections === 2,
      "the final attempted write is not dispatched or journaled as a call": ({ events }) =>
        events.filter(({ type }) => type === "tool-call").every(({ data }) => data.toolName === "read"),
      "local factual fallback makes incompleteness explicit": ({ outcome }) => outcome.answer.includes("Turn incomplete"),
    },
  },
];
