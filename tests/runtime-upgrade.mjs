// Opt-in: node tests/runtime-upgrade.mjs PREVIOUS.tgz NEW.tgz
// Uses only trusted, already packed Vain releases and the repository's provisioned node_modules.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream, realpathSync } from "node:fs";
import { access, copyFile, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const sandbox = "/usr/bin/sandbox-exec";
const tar = "/usr/bin/tar";
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const pathComponent = /^[0-9A-Za-z_][0-9A-Za-z_.@+-]*$/;
const literal = (path) => `(literal ${JSON.stringify(path)})`;
const subpath = (path) => `(subpath ${JSON.stringify(path)})`;
const within = (dir, path) => path.startsWith(dir + sep);

function policy({ executables, files = [], directories = [], writable }) {
  const system = ["/usr/lib", "/System/Library", "/Library/Apple/usr/lib", "/usr/share"];
  // sandbox-exec matches the canonical path after symlink resolution (e.g. /usr/bin/tar -> /usr/bin/bsdtar).
  const canonical = [...new Set(executables.flatMap((path) => {
    try { return [path, realpathSync(path)]; } catch { return [path]; }
  }))];
  return `(version 1)
(deny default)
(allow process-exec ${canonical.map(literal).join(" ")})
(allow sysctl-read file-read-metadata)
(allow file-read* file-map-executable ${[...system, ...directories].map(subpath).join(" ")}
  ${["/", "/dev/null", "/dev/urandom", "/dev/random", ...canonical, ...files].map(literal).join(" ")})
(allow file-write-data (literal "/dev/null"))
${writable ? `(allow file-write* ${subpath(writable)})` : ""}
(deny network*)`;
}

function run(label, profile, bin, args, cwd, env) {
  const result = spawnSync(sandbox, ["-p", profile, bin, ...args], {
    cwd, env, encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`${label}: sandboxed command failed (${result.error?.code ?? result.signal ?? result.status})`);
  }
  return result.stdout.trimEnd();
}

async function digest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function regular(path) {
  const stat = await lstat(path);
  assert.ok(stat.isFile() && await realpath(path) === path, "Expected a real regular file");
  return stat;
}

async function fileIdentity(path) {
  const { ino, dev, ctimeMs, mtimeMs, size, mode } = await regular(path);
  return { ino, dev, ctimeMs, mtimeMs, size, mode, digest: await digest(path) };
}

async function artifact(input) {
  const path = resolve(input);
  const version = /^vain-(.+)\.tgz$/.exec(basename(path))?.[1];
  assert.ok(versionPattern.test(version ?? ""), "Use a local vain-VERSION.tgz artifact");
  // Canonicalize the parent only; do not allow an artifact symlink.
  const canonical = join(await realpath(dirname(path)), basename(path));
  return { path: canonical, version, original: await fileIdentity(canonical) };
}

async function unpack(input, role, temp, env) {
  const directory = join(temp, `${role}-${input.version}`);
  const extraction = join(temp, `extract-${role}`);
  await mkdir(extraction, { mode: 0o700 });
  const archiveProfile = policy({ executables: [tar], files: [input.path], directories: [extraction], writable: extraction });
  const members = run(`${role} archive members`, archiveProfile, tar, ["-tzf", input.path], extraction, env).split("\n");
  const listing = run(`${role} archive types`, archiveProfile, tar, ["-tvzf", input.path], extraction, env).split("\n");
  assert.ok(listing.length === members.length && listing.every((row) => row.startsWith("-") || row.startsWith("d")),
    `${role}: archive must contain only regular files and directories`);
  const names = new Set();
  for (const member of members) {
    const name = member.replace(/\/$/, "");
    const parts = name.split("/");
    assert.ok(parts[0] === "package" && parts.every((part) => pathComponent.test(part)) &&
      !/\.(?:pem|key|p12|pfx|crt)$/i.test(name) && !names.has(name), `${role}: unsafe or duplicate archive member`);
    names.add(name);
  }
  assert.ok(names.has("package/package.json"), `${role}: missing packed manifest`);
  run(`${role} extraction`, archiveProfile, tar,
    ["--no-same-owner", "--no-same-permissions", "-xzf", input.path, "-C", extraction], extraction, env);
  const extracted = join(extraction, "package");
  const manifestPath = join(extracted, "package.json");
  await regular(manifestPath);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(manifest.name, "vain", `${role}: not a Vain package`);
  assert.equal(manifest.version, input.version, `${role}: version differs from the artifact filename`);
  assert.ok(manifest.dependencies && typeof manifest.dependencies === "object" && !Array.isArray(manifest.dependencies),
    `${role}: missing production dependency manifest`);
  const bin = manifest.bin?.vain;
  assert.ok(typeof bin === "string" && bin.split("/").every((part) => pathComponent.test(part)),
    `${role}: unsafe or missing CLI entry`);

  const modules = join(directory, "node_modules");
  const bins = join(modules, ".bin");
  const pkg = join(modules, "vain");
  await mkdir(bins, { recursive: true, mode: 0o700 });
  await rename(extracted, pkg);
  const entry = join(pkg, bin);
  await regular(entry);
  await access(entry, constants.X_OK);
  await symlink(relative(bins, entry), join(bins, "vain"));
  return { directory, modules, pkg, entry, manifest };
}

async function dependencyAt(provisioned, name) {
  const path = join(provisioned, name);
  const target = await realpath(path);
  assert.ok(within(provisioned, target) && (await lstat(target)).isDirectory(),
    `Dependency must be provisioned inside node_modules: ${name}`);
  const info = await lstat(path);
  const link = info.isSymbolicLink() ? await readlink(path) : null;
  const manifest = await fileIdentity(join(target, "package.json"));
  return { target, link, ino: info.ino, ctimeMs: info.ctimeMs, manifest };
}

async function linkDependencies(installed, provisioned, dependencies) {
  for (const name of Object.keys(installed.manifest.dependencies)) {
    assert.ok(/^(?:@[a-z\d-]+\/)?[a-z\d][a-z\d._-]*$/i.test(name) && name !== "vain", "Invalid dependency name");
    if (!dependencies.has(name)) dependencies.set(name, await dependencyAt(provisioned, name));
    const link = join(installed.modules, name);
    await mkdir(dirname(link), { recursive: true, mode: 0o700 });
    await symlink(dependencies.get(name).target, link, "dir");
  }
}

async function main(args) {
  assert.equal(args.length, 2, "Usage: node tests/runtime-upgrade.mjs PREVIOUS.tgz NEW.tgz");
  assert.ok(process.platform === "darwin" && Number(process.versions.node.split(".")[0]) >= 24,
    "Offline upgrade smoke requires macOS sandbox-exec and Node 24+");
  await access(sandbox, constants.X_OK);
  const [previous, next] = await Promise.all(args.map(artifact));
  assert.notEqual(previous.original.digest, next.original.digest, "Provide two different release archives");
  const provisioned = join(await realpath(root), "node_modules");
  assert.ok((await lstat(provisioned)).isDirectory(), "Expected an existing, real node_modules directory");
  const node = await realpath(process.execPath);
  const temp = await realpath(await mkdtemp(join(tmpdir(), "vain-runtime-upgrade-")));
  const dependencies = new Map();
  try {
    const home = join(temp, "home");
    const scratch = join(temp, "tmp");
    const workspace = join(temp, "workspace");
    await Promise.all([home, scratch, workspace].map((dir) => mkdir(dir, { mode: 0o700 })));
    const env = { PATH: dirname(node), HOME: home, TMPDIR: scratch, LANG: "en_US.UTF-8" };
    const old = await unpack(previous, "previous", temp, env);
    const fresh = await unpack(next, "new", temp, env);
    await linkDependencies(old, provisioned, dependencies);
    await linkDependencies(fresh, provisioned, dependencies);

    const active = join(temp, "active");
    const pending = join(temp, "next-active");
    const binary = join(active, "node_modules", ".bin", "vain");
    const profile = (installed) => policy({
      executables: [node, "/usr/bin/env", installed.entry],
      directories: [dirname(node), installed.directory, provisioned, home, scratch, workspace],
    });
    async function activate(installed, label) {
      await symlink(basename(installed.directory), pending, "dir");
      await rename(pending, active);
      assert.equal(await realpath(binary), installed.entry, `${label}: active bin did not switch`);
      assert.ok(run(label, profile(installed), binary, ["--version"], workspace, env) === installed.manifest.version,
        `${label}: CLI version does not match the activated artifact`);
      console.log(`PASS ${label}: Vain ${installed.manifest.version}`);
    }

    await activate(old, "previous");
    try {
      await activate(fresh, "upgrade");
      assert.ok(Object.hasOwn(fresh.manifest.exports ?? {}, "./runtime/v1"), "New artifact does not explicitly export runtime/v1");
      // The consumer resolves only the new prefix's installed package by public specifier.
      const consumer = join(fresh.directory, "runtime-documents.mjs");
      await copyFile(join(root, "tests", "fixtures", "runtime-documents.mjs"), consumer, constants.COPYFILE_EXCL);
      const output = run("new public runtime", profile(fresh), node,
        [join(active, basename(consumer))], workspace, env);
      assert.ok(output === "Maintenance: Tuesday at 09:00 UTC [notes].", "New runtime consumer did not verify its result");
      console.log("PASS new public vain/runtime/v1 consumer");
    } finally {
      await activate(old, "rollback");
    }
  } finally {
    try {
      for (const [label, input] of [["previous", previous], ["new", next]]) {
        assert.deepEqual(await fileIdentity(input.path), input.original, `${label} archive changed`);
      }
      for (const [name, original] of dependencies) {
        assert.deepEqual(await dependencyAt(provisioned, name), original, `Provisioned dependency changed: ${name}`);
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  console.log("PASS offline upgrade/rollback smoke; release archives and provisioned dependencies preserved");
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`FAIL offline upgrade/rollback smoke: ${error.message}`);
  process.exitCode = 1;
});
