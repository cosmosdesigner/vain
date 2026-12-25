import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, readdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { createCodingApplication } from "../build/host/coding-application.js";

const reset = fileURLToPath(new URL("./fixtures/dto-baseline/reset.mjs", import.meta.url));
export const changedFiles = ["src/account.ts", "src/notification.ts", "src/profile.test.ts", "src/profile.ts"];
export const instruction = "Add optional locale to AccountDto and use it in both consumers, preserving displayName fallback. Add regression coverage. For this fixture the two functions should return locale when present, otherwise displayName. Preserve USER-NOTE.txt and run npm test.";

export async function makeDtoFixture() {
  const directory = await mkdtemp(join(tmpdir(), "vain-dto-m4-"));
  execFileSync(process.execPath, [reset, directory]);
  return directory;
}

export async function snapshot(directory) {
  const files = {};
  for (const path of (await readdir(directory, { recursive: true, withFileTypes: true })).filter((entry) => !entry.isDirectory())) {
    const key = join(path.parentPath.slice(directory.length), path.name).replace(/^[/\\]/, "");
    files[key] = await readFile(join(directory, key), "utf8");
  }
  return files;
}

export async function acceptDto(directory, provider, model, hooks = {}) {
  const before = await snapshot(directory);
  const app = await createCodingApplication({ workspace: directory, profile: { kind: "personal" }, provider });
  const turn = await app.runTurn({
    sessionId: "dto", instruction, model,
    budget: { modelRounds: 20, timeoutMs: 480_000 },
    approve: ({ target }) => target.command === "npm" && target.args?.length === 1 && target.args[0] === "test"
      ? "allow" : "deny",
    ...hooks,
  });
  const events = await app.store.readSession("dto", turn.turnId);
  const results = events.filter(({ type }) => type === "tool-result").map(({ data }) => JSON.parse(data.result));
  assert.equal(turn.status, "completed", `${turn.reason}; tool outcomes: ${JSON.stringify(results.map(({ ok, code, path, command, exitCode }) => ({ ok, code, path, command, exitCode })))}`);
  const after = await snapshot(directory);
  const diff = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((path) => before[path] !== after[path]).sort();
  assert.deepEqual(diff, changedFiles);
  assert.match(after["src/account.ts"], /locale\?\s*:\s*string/);
  for (const path of ["src/profile.ts", "src/notification.ts"]) assert.match(after[path], /locale/);
  assert.match(after["src/profile.test.ts"], /locale/);
  for (const path of changedFiles) assert.ok(results.some((result) => result.path === path && result.diff && result.changed));
  const testIndex = results.findLastIndex(({ command }) => command === "npm");
  const lastChange = results.findLastIndex(({ diff, changed }) => diff && changed);
  assert.ok(testIndex > lastChange, "npm test must run after the last workspace patch");
  const testCommand = results[testIndex];
  assert.deepEqual(testCommand?.args, ["test"]);
  assert.equal(testCommand?.exitCode, 0, testCommand?.stderr);
  assert.match(testCommand.stdout, /(?:#|ℹ) pass [1-9]\d*/);
  assert.match(testCommand.stdout, /(?:#|ℹ) fail 0/);
  assert.ok(testCommand.cwd.endsWith(directory.split("/").at(-1)));
  // Verify independent behaviour from the changed sources, not just model-written assertions.
  execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { profileLabel } from "./src/profile.ts";
    import { notificationRecipient } from "./src/notification.ts";
    for (const consumer of [profileLabel, notificationRecipient]) {
      assert.equal(consumer({ id: "1", displayName: "Ada" }), "Ada");
      assert.equal(consumer({ id: "1", displayName: "Ada", locale: "pt-PT" }), "pt-PT");
    }
  `], { cwd: directory });
  return { turn, events, results, diff, before, after };
}
