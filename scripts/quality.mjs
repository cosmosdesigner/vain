import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runStages, verifyEvalReport, verifyPackedManifest, verifyTestReport } from "./gates-evidence.mjs";
import { offlinePackageManagerEnv, stageDependencies } from "./gates-dependencies.mjs";
import { stageTree } from "./gates-tree.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const installed = args.length === 1 && args[0] === "--ci-installed";
const cleanEnv = (path) => ({
  PATH: path,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  ...offlinePackageManagerEnv,
  LANG: "en_US.UTF-8",
});
const path = [dirname(process.execPath), process.env.PATH].filter(Boolean).join(":");

function command(bin, args, { cwd, env, log = true, timeout = 120_000 }) {
  const result = spawnSync(bin, args, { cwd, env, timeout, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (log) {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  }
  if (result.error || result.status !== 0) {
    throw new Error(`${bin === "git" ? "Git metadata" : bin} failed (${result.error?.code ?? result.signal ?? result.status})`);
  }
  return result.stdout;
}

async function main() {
  assert.ok(!args.length || installed, "usage: node scripts/quality.mjs [--ci-installed]");
  const record = (id, { status, detail }) => console.log(`${status} ${id}${detail ? ` — ${detail}` : ""}`);
  const temp = await realpath(await mkdtemp(join(tmpdir(), "vain-quality-")));
  const cwd = join(temp, "source");
  const home = join(temp, "home");
  const env = {
    ...cleanEnv(path), HOME: home, TMPDIR: join(temp, "tmp"),
    npm_config_userconfig: join(home, "npm-user.conf"),
    npm_config_globalconfig: join(home, "npm-global.conf"),
  };
  const git = (...args) => command("git", ["-c", "core.fsmonitor=false", ...args], { cwd: root, env, log: false });
  const run = (bin, args, options) => command(bin, args, { cwd, env, ...options });
  const pnpm = (script, ...args) => run("pnpm", ["run", script, ...args]);
  const release = join(temp, "release");
  const workspace = join(temp, "package-smoke");
  let binary;
  let packedVersion;
  let identity;
  try {
    const passed = await runStages([
      { id: "tree", async run() {
        await Promise.all([cwd, env.HOME, env.TMPDIR, workspace].map((dir) => mkdir(dir, { mode: 0o700 })));
        await Promise.all([env.npm_config_userconfig, env.npm_config_globalconfig]
          .map((file) => writeFile(file, "", { mode: 0o600, flag: "wx" })));
        const head = git("rev-parse", "HEAD").trim();
        const dirty = Boolean(git("status", "--porcelain", "--untracked-files=normal").trim());
        const candidates = git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0");
        identity = { ...await stageTree(root, cwd, candidates), head, dirty };
        console.log(`TREE_ID=${identity.treeId}\nHEAD=${head}\nDIRTY=${dirty}`);
        return `${identity.count} staged inputs; no original build outputs or state`;
      } },
      { id: "prerequisites", after: ["tree"], async run() {
        assert.equal(process.platform, "darwin", "required macOS sandbox and PTY are not verified on this platform");
        assert.equal(Number(process.versions.node.split(".")[0]), 24, "use Node 24 (same major as CI)");
        await access("/usr/bin/sandbox-exec");
        const manifest = JSON.parse(await readFile(join(cwd, "package.json"), "utf8"));
        await stageDependencies(join(root, "node_modules"), join(cwd, "node_modules"), manifest);
        const version = run("pnpm", ["--version"], { log: false }).trim();
        assert.match(version, /^\d+\.\d+\.\d+/, "no provisioned pnpm version");
        run("python3", ["--version"]);
        return `Node ${process.versions.node}, pnpm ${version}; isolated copy of provisioned node_modules, no install`;
      } },
      { id: "typecheck", after: ["prerequisites"], run: () => { pnpm("typecheck"); } },
      { id: "tests (includes build)", after: ["prerequisites"], run() {
        const report = verifyTestReport(pnpm("test"));
        record(report.skipped[0], { status: "SKIP", detail: "only applicable on unsupported POSIX platforms" });
        return `${report.passed} passed; 1 expected unsupported-platform skip`;
      } },
      { id: "scripted eval", after: ["prerequisites"], run() {
        return verifyEvalReport(pnpm("eval")).join(", ");
      } },
      { id: "packed release", after: ["prerequisites"], async run() {
        pnpm("pack:release", release);
        const source = JSON.parse(await readFile(join(cwd, "package.json"), "utf8"));
        const archive = `vain-${source.version}.tgz`;
        run("shasum", ["-a", "256", "-c", "SHA256SUMS"], { cwd: release });
        const prefix = join(temp, "extracted");
        await mkdir(prefix, { mode: 0o700 });
        run("tar", ["-xzf", join(release, archive), "-C", prefix]);
        const extracted = join(prefix, "package");
        const packedManifest = join(extracted, "package.json");
        assert.ok((await lstat(packedManifest)).isFile() && await realpath(packedManifest) === packedManifest,
          "packed manifest must be a regular file");
        const manifest = JSON.parse(await readFile(packedManifest, "utf8"));
        verifyPackedManifest(source, manifest);
        const entry = resolve(extracted, manifest.bin.vain);
        const binPath = relative(extracted, entry);
        assert.ok(binPath && !binPath.startsWith(".."), "packed CLI entry must stay inside the package");
        assert.ok((await lstat(entry)).isFile() && await realpath(entry) === entry, "packed CLI entry must be a regular file");
        await access(entry, constants.X_OK);
        packedVersion = manifest.version;
        if (installed) {
          // Recreate the installed npm layout from the tarball and the frozen graph;
          // no package resolution, lifecycle scripts, or links to the source build.
          const modules = join(temp, "installed-prefix", "node_modules");
          const bins = join(modules, ".bin");
          await mkdir(bins, { recursive: true, mode: 0o700 });
          const pkg = join(modules, "vain");
          await rename(extracted, pkg);
          for (const name of Object.keys(manifest.dependencies)) {
            assert.match(name, /^(?:@[a-z\d-]+\/)?[a-z\d][a-z\d._-]*$/);
            const link = join(modules, name);
            await mkdir(dirname(link), { recursive: true, mode: 0o700 });
            await symlink(await realpath(join(cwd, "node_modules", name)), link, "dir");
          }
          binary = join(bins, "vain");
          await symlink(relative(bins, join(pkg, binPath)), binary, "file");
          assert.equal(await realpath(binary), join(pkg, binPath));
          return `${archive}; disposable installed prefix and bin link using provisioned production dependencies`;
        }
        const pkg = extracted;
        await symlink(await realpath(join(cwd, "node_modules")), join(pkg, "node_modules"), "dir");
        binary = entry;
        return `${archive}; extracted CLI with dependency symlink (not an installer check)`;
      } },
      { id: installed ? "installed package smoke" : "extracted package smoke", after: ["packed release"], async run() {
        assert.equal(run(binary, ["--version"], { cwd: workspace }).trim(), packedVersion);
        run("python3", [join(cwd, "tests/knowledge-pty.py"), binary, workspace, temp], { cwd: workspace });
        return `version ${packedVersion}; packed offline help and zero provider requests`;
      } },
      { id: "offline PTY replay", after: ["packed release"], run() {
        run("python3", ["tests/terminal-replay.py", binary, "--temp-dir", env.TMPDIR], { timeout: 240_000 });
        return "packed CLI with scripted loopback provider";
      } },
      { id: "offline release replay", after: ["packed release"], run() {
        run("python3", ["tests/release-replay.py", binary, "--temp-dir", env.TMPDIR], { timeout: 120_000 });
        return "packed CLI: caller lookup, repair, interrupted verification and SQLite v1 migration/restore";
      } },
      { id: "live model", required: false, skip: "not run by this gate; separate paired evidence required" },
      ...(!installed ? [{ id: "installed package smoke", required: false, skip: "local smoke uses an extracted package" }] : []),
      { id: "clean package install", required: false, skip: "no installer invocation or fresh dependency resolution" },
    ], record);
    // Machine-readable correlation value for the paired runner, even on a failed gate.
    if (identity) console.log(`GATE_SUMMARY TREE_ID=${identity.treeId} HEAD=${identity.head} DIRTY=${identity.dirty}`);
    record("offline quality gate", { status: passed ? "PASS" : "FAIL" });
    process.exitCode = passed ? 0 : 1;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`FAIL offline quality gate — ${error.message}`);
  process.exitCode = 1;
});
