import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const verifier = new URL("../scripts/release-artifacts.mjs", import.meta.url);

test("the release verifier CLI writes nonempty JSON when invoked through a directory alias", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-release-verifier-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const release = join(root, "release folder"), alias = join(root, "release alias");
  await mkdir(release);
  await symlink(release, alias, "junction"); // Directory symlink on POSIX; junction on Windows.
  await copyFile(verifier, join(release, "release-artifacts.mjs"));

  const version = "1.2.3", filename = `vain-${version}.tgz`;
  const bytes = Buffer.from("synthetic release artifact");
  await writeFile(join(release, filename), bytes);
  await writeFile(join(release, "SHA256SUMS"), `${createHash("sha256").update(bytes).digest("hex")}  ${filename}\n`);

  const child = spawnSync(process.execPath, [join(alias, "release-artifacts.mjs"), "verify", alias],
    { encoding: "utf8", timeout: 10_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.ok(child.stdout.trim(), "verify must print a JSON report for the installer");
  assert.deepEqual(JSON.parse(child.stdout), { vain: { filename, path: join(alias, filename), version } });
});

test("importing the release verifier as a library does not run its CLI", () => {
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    const { verifyRelease } = await import(${JSON.stringify(verifier.href)});
    if (typeof verifyRelease !== "function") process.exitCode = 1;
  `, "--", fileURLToPath(import.meta.url), "verify", "."], { encoding: "utf8", timeout: 10_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "");
});
