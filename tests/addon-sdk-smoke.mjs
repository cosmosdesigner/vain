import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

// Build an independent consumer against only the public packed SDK.
const dir = await mkdtemp(join(tmpdir(), "vain-sdk-smoke-"));
try {
  const release = join(dir, "release");
  execFileSync("pnpm", ["run", "pack:release", release], { stdio: "inherit" });
  const sdk = (await readdir(release)).find(name => /^vain-sdk-.*\.tgz$/.test(name));
  assert.ok(sdk);
  const modules = join(dir, "node_modules/@vain/sdk");
  await mkdir(modules, { recursive: true });
  execFileSync("tar", ["-xzf", join(release, sdk), "--strip-components=1", "-C", modules]);
  const consumer = join(dir, "external");
  await mkdir(consumer);
  for (const file of ["build.mjs", "manifest.mjs", "entry.js", "package.json"]) {
    await cp(join("addons/vain-git", file), join(consumer, file));
  }
  const archive = join(dir, "external.vain-addon");
  const digest = execFileSync(process.execPath, ["build.mjs", archive], { cwd: consumer, encoding: "utf8" }).trim();
  const inspected = JSON.parse(execFileSync(process.execPath, ["build/terminal/cli.js", "addons", "inspect",
    archive, "--digest", digest, "--profile", "personal", "--state-dir", join(dir, "state")], { encoding: "utf8" }));
  assert.equal(inspected.digest, digest);
  assert.equal(inspected.manifest.contributions.tools.length, 5);
  console.log("PASS independent Git package built with packed SDK and inspected by CLI");
} finally {
  await rm(dir, { recursive: true, force: true });
}
