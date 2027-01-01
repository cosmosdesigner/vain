import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const rootFiles = new Set([
  "package.json", "pnpm-lock.yaml", "tsconfig.json", "manual.json", "README.md",
  "add-ons.md", "daily-interface.md", "release.md", "vain.config.example.json",
  ".github/workflows/quality.yml", ".github/workflows/native-quality.yml",
  "packages/sdk/package.json", "packages/sdk/README.md", "packages/sdk/tsconfig.json",
  "packages/sdk/tsconfig.consumer.json", "packages/sdk/examples/word-count.ts", "packages/sdk/tests/consumer.test.ts",
  "scripts/addon-catalog.mjs", "scripts/knowledge-index.mjs", "scripts/offline-baseline.mjs",
  "scripts/pack-release.mjs", "scripts/release-artifacts.mjs", "scripts/install-release.sh", "scripts/install-release.ps1",
  "scripts/build-windows-helper.ps1", "native/windows/runner.cpp",
  "tests/native-platform.mjs", "tests/fixtures/conpty-smoke.cpp",
  "tests/terminal-replay.py", "tests/release-replay.py", "tests/knowledge-pty.py", "tests/dto-acceptance.mjs",
  "tests/runtime-pilot.mjs", "tests/runtime-pilot-battery.mjs",
  "tests/fixtures/session-v1.sql", "tests/fixtures/dto-baseline/template/package.json",
]);
const protectedName = /(?:^|\/)(?:[^/]*(?:credentials?|secrets?)[^/]*|node_modules|build|dist|state)(?:\/|$)/i;
const publicInputs = [
  /^src\/(?:[A-Za-z0-9_][A-Za-z0-9._-]*\/)*[A-Za-z0-9_][A-Za-z0-9._-]*\.(?:ts|tsx|cts|mts)$/,
  /^scripts\/(?:quality|gates-[a-z-]+)\.mjs$/,
  /^addons\/vain-(?:git|search|test|docs)\/(?:entry\.js|manifest\.mjs|build\.mjs|package\.json)$/,
  /^tests\/[A-Za-z0-9_][A-Za-z0-9._-]*\.test\.mjs$/,
  /^tests\/evals\/(?:cases|run|paired|paired-fixture)\.mjs$/,
  /^tests\/fixtures\/(?:[a-z][a-z0-9-]*\/)*[a-z][a-z0-9-]*\.m?js$/,
  /^tests\/fixtures\/dto-baseline\/template\/src\/[a-z][a-z0-9.-]*\.ts$/,
];

export function isGateInput(path) {
  return !protectedName.test(path) && (rootFiles.has(path) || publicInputs.some((pattern) => pattern.test(path)));
}

async function gateDirectory(root, name) {
  const info = await lstat(join(root, name)).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info && !info.isDirectory()) throw new Error(`Not a regular gate input directory: ${name}`);
  return Boolean(info);
}

async function assertTestCoverage(root, candidates) {
  if (!await gateDirectory(root, "tests")) return;
  // Match the root test script's shell glob, including files Git would omit as ignored.
  for (const name of await readdir(join(root, "tests"))) {
    if (name.startsWith(".") || !name.endsWith(".test.mjs")) continue;
    const path = `tests/${name}`;
    if (!isGateInput(path)) throw new Error("A file matching tests/*.test.mjs is outside the safe gate allowlist");
    if (!candidates.has(path)) throw new Error(`Test matches tests/*.test.mjs but is not a Git gate input: ${path}`);
  }
}

async function assertSourceCoverage(root, candidates) {
  if (!await gateDirectory(root, "src")) return;
  // tsconfig includes unimported TypeScript sources; inspect names/types, not contents.
  async function visit(directory) {
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        await visit(path);
      } else if (/\.(?:ts|tsx|cts|mts)$/i.test(entry.name)) {
        if (!isGateInput(path)) throw new Error("A TypeScript file under src is outside the safe gate allowlist");
        if (!entry.isFile()) throw new Error(`Not a regular gate input file: ${path}`);
        if (!candidates.has(path)) throw new Error(`TypeScript file is not a Git gate input: ${path}`);
      } else if (entry.isSymbolicLink()) {
        // A linked directory could contain TypeScript files. Do not follow it.
        throw new Error("Cannot verify TypeScript input coverage through a symlink under src");
      }
    }
  }
  await visit("src");
}

// Copy and hash the same bytes. Never follow an input symlink, including ancestor directories.
export async function stageTree(root, destination, candidates) {
  const inputs = new Set(candidates);
  await assertTestCoverage(root, inputs);
  await assertSourceCoverage(root, inputs);
  const hash = createHash("sha256").update("vain-quality-tree-v1\0");
  let count = 0;
  for (const relative of [...inputs].filter(isGateInput).sort()) {
    try {
      const parts = relative.split("/");
      for (let n = 1; n <= parts.length; n++) {
        const path = join(root, ...parts.slice(0, n));
        const info = await lstat(path);
        if (n < parts.length) {
          if (!info.isDirectory()) throw new Error(`Not a regular gate input directory: ${relative}`);
          continue;
        }
        if (!info.isFile()) throw new Error(`Not a regular gate input file: ${relative}`);
        const bytes = await readFile(path);
        const executable = Boolean(info.mode & 0o111);
        const target = join(destination, relative);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes, { mode: executable ? 0o700 : 0o600, flag: "wx" });
        hash.update(JSON.stringify([relative, executable, bytes.length]) + "\0").update(bytes);
        count++;
      }
    } catch (error) {
      // A tracked input may be deleted in the worktree. Its absence is represented by the snapshot.
      if (error.code !== "ENOENT") throw error;
    }
  }
  if (!count) throw new Error("No gate inputs found");
  return { treeId: hash.digest("hex"), count };
}
