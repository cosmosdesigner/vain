import { constants } from "node:fs";
import { access, copyFile, lstat, mkdir, readdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

// pnpm 10 uses npm_config_*; newer pnpm versions use PNPM_CONFIG_*.
// Both namespaces must reach lifecycle scripts, which invoke pnpm again.
export const offlinePackageManagerEnv = Object.freeze({
  npm_config_offline: "true",
  npm_config_verify_deps_before_run: "false",
  npm_config_manage_package_manager_versions: "false",
  npm_config_update_notifier: "false",
  PNPM_CONFIG_OFFLINE: "true",
  PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
  PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: "false",
  PNPM_CONFIG_UPDATE_NOTIFIER: "false",
  COREPACK_ENABLE_NETWORK: "0",
});

function isWithin(root, path) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function internalTarget(root, path, label) {
  const target = await realpath(path).catch((error) => {
    throw new Error(`Broken provisioned dependency ${label} (${error.code})`);
  });
  if (!isWithin(root, target)) throw new Error(`Provisioned dependency ${label} points outside node_modules`);
  return target;
}

// Handle the POSIX pnpm shim template without running it. Relative exec targets
// must resolve in the copy; embedded absolute NODE_PATH entries must be relocated.
function relocateShim(text, path, roots) {
  const label = `bin shim: ${path}`;
  const unsupported = () => new Error(`Unsupported provisioned dependency ${label}`);
  const targets = [];
  const basedir = dirname(join(roots[0], path));
  const assertRelativeEntry = (tail) => {
    if (!tail || isAbsolute(tail) || /[\\`$]/.test(tail) || !isWithin(roots[0], resolve(basedir, tail))) {
      throw unsupported();
    }
  };
  if (!text.startsWith("#!/bin/sh\n")) throw unsupported();
  const relocated = text.split("\n").map((line) => {
    if (/^\s*exec\s/.test(line)) {
      const target = line.match(/"\$basedir\/([^"\\`$]+)"\s+"\$@"\s*$/)?.[1]
        ?? line.match(/^\s*exec\s+(?:"\$basedir\/node(?:\.exe)?"|node(?:\.exe)?)\s+"\$basedir_(?:abs|win)"\/'([^'"\\`$]+)'\s+"\$@"\s*$/)?.[1];
      if (!target || isAbsolute(target)) throw unsupported();
      targets.push(target);
    }
    if (!/^\s*export NODE_PATH=/.test(line)) return line;
    // Recent pnpm 12 shims are already relocatable. Validate every generated
    // "$basedir_abs"/'relative/path' component before preserving the assignment.
    const value = line.slice(line.indexOf("=") + 1);
    if (value.startsWith('"$basedir_abs"/')) {
      const entries = value.split(":");
      if (entries.at(-1) === '"$NODE_PATH"') entries.pop();
      for (const entry of entries) {
        const tail = entry.match(/^"\$basedir_abs"\/'([^'"]+)'$/)?.[1];
        assertRelativeEntry(tail);
        // Generated paths only ascend from the real .bin directory, never
        // after descending into a component that could be a symlink.
        const segments = tail.split("/");
        const descent = segments.findIndex((segment) => segment !== "..");
        if (descent >= 0 && segments.slice(descent).includes("..")) throw unsupported();
      }
      return line;
    }
    // Older pnpm 12 shims single-quote the absolute list and append the
    // inherited value outside those quotes.
    const literal = line.match(/^(\s*export NODE_PATH=)'([^']+)'(:"\$NODE_PATH")?$/);
    const assignment = literal ?? line.match(/^(\s*export NODE_PATH=)"([^"]+)"$/);
    if (!assignment) throw unsupported();
    const entries = assignment[2].split(":").map((entry) => {
      if (!literal && entry === "$NODE_PATH") return entry;
      if (!literal && entry.startsWith("$basedir/")) {
        assertRelativeEntry(entry.slice("$basedir/".length));
        return entry;
      }
      const root = isAbsolute(entry) && roots.find((root) => isWithin(root, entry));
      if (!root || /["\\`$]/.test(entry)) throw unsupported();
      return `$basedir/${relative(basedir, join(roots[0], relative(root, entry))) || "."}`;
    });
    return `${assignment[1]}"${entries.join(":")}${literal?.[3] ? ":$NODE_PATH" : ""}"`;
  }).join("\n");
  if (!targets.length) throw unsupported();
  return { label, relocated, targets };
}

async function assertBin(root, path, label) {
  const target = await internalTarget(root, path, label);
  if (!(await stat(target)).isFile()) throw new Error(`Provisioned dependency ${label} is not a regular file`);
  await access(target, constants.X_OK).catch((error) => {
    throw new Error(`Provisioned dependency ${label} is not executable (${error.code})`);
  });
}

export async function stageDependencies(source, destination, manifest) {
  const info = await lstat(source).catch((error) => {
    throw new Error(`Provisioned node_modules directory is unavailable (${error.code})`);
  });
  if (!info.isDirectory()) throw new Error("Provisioned node_modules must be a real directory");
  const root = await realpath(source);
  const staged = resolve(destination);
  const links = [];
  const bins = [];
  const shims = [];

  async function copyDirectory(directory = "") {
    await mkdir(join(staged, directory));
    const inBin = directory.split(sep).at(-1) === ".bin";
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const from = join(root, path);
      const to = join(staged, path);
      if (entry.name === ".bin" && !entry.isDirectory()) {
        throw new Error(`Provisioned dependency bin directory is not a real directory: ${path}`);
      }
      if (inBin) bins.push(path);
      if (entry.isSymbolicLink()) {
        const target = await internalTarget(root, from, `link: ${path}`);
        links.push({ path, to, target: join(staged, relative(root, target)) });
      } else if (entry.isDirectory() && !inBin) {
        await copyDirectory(path);
      } else if (entry.isFile() && inBin) {
        const { relocated, ...shim } = relocateShim(await readFile(from, "utf8"), path, [root, resolve(source)]);
        shims.push({ path, ...shim });
        await writeFile(to, relocated, { flag: "wx", mode: (await lstat(from)).mode & 0o777 });
      } else if (entry.isFile()) {
        // Never hard-link package files, even if the provisioned files are hard links.
        await copyFile(from, to, constants.COPYFILE_EXCL);
      } else {
        throw new Error(`Unsupported provisioned dependency entry: ${path}`);
      }
    }
  }

  await copyDirectory();
  for (const { to, target } of links) await symlink(relative(dirname(to), target) || ".", to);
  const stagedRoot = await realpath(staged);
  for (const { path, to } of links) await internalTarget(stagedRoot, to, `link: ${path}`);
  for (const path of new Set([...bins, join(".bin", "tsc")])) {
    await assertBin(stagedRoot, join(stagedRoot, path), `bin: ${path}`);
  }
  for (const { path, label, targets } of shims) {
    for (const target of new Set(targets)) {
      const bin = `${dirname(join(stagedRoot, path))}/${target}`;
      if (!isWithin(stagedRoot, bin)) throw new Error(`Provisioned dependency ${label} points outside node_modules`);
      await assertBin(stagedRoot, bin, label);
    }
  }
  const names = new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})]);
  for (const name of names) {
    if (!/^(?:@[a-z\d][a-z\d._-]*\/)?[a-z\d][a-z\d._-]*$/i.test(name)) {
      throw new Error(`Invalid provisioned dependency name: ${name}`);
    }
    const path = await internalTarget(stagedRoot, join(stagedRoot, name, "package.json"), `package: ${name}`);
    if (!(await stat(path)).isFile()) throw new Error(`Provisioned dependency package manifest is not a regular file: ${name}`);
  }
}
