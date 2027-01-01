import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { npm } from "./release-artifacts.mjs";

if (process.argv.length !== 3) throw new Error("Usage: pnpm run pack:release /path/to/new-release-dir");
const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
async function prospective(path) {
  try { return await realpath(path); }
  catch (error) {
    if (error?.code !== "ENOENT" || dirname(path) === path) throw error;
    return resolve(await prospective(dirname(path)), relative(dirname(path), path));
  }
}
const output = await prospective(resolve(process.argv[2]));
const inside = (parent, child) => {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
};
if (inside(output, root) || inside(root, output) ||
    [homedir(), process.cwd()].some(path => !relative(resolve(path), output))) {
  throw new Error("Release output must be a separate, non-parent directory");
}
try {
  const entries = await readdir(output);
  if (entries.length) throw new Error("Release output must be new or empty");
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}
await mkdir(output, { mode: 0o700, recursive: true });
const stage = await mkdtemp(join(dirname(output), ".vain-build-"));
try {
  const sdkReadme = "packages/sdk/README.md";
  const readme = join(root, sdkReadme);
  if (!(await lstat(readme)).isFile() || await realpath(readme) !== readme) {
    throw new Error("SDK README must be a regular source file");
  }
  for (const file of ["src", "tsconfig.json", "package.json", "manual.json", "packages/sdk/tsconfig.json",
    "packages/sdk/package.json", sdkReadme, "release.md", "daily-interface.md", "add-ons.md", "vain.config.example.json"]) {
    await cp(join(root, file), join(stage, file), { recursive: true });
  }
  await symlink(join(root, "node_modules"), join(stage, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  for (const project of ["tsconfig.json", "packages/sdk/tsconfig.json"]) {
    execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", project], { cwd: stage, stdio: "inherit" });
  }
  if (process.platform !== "win32") await chmod(join(stage, "build/terminal/cli.js"), 0o755);
  execFileSync(process.execPath, [join(root, "scripts/knowledge-index.mjs"), stage], { stdio: "inherit" });
  execFileSync(process.execPath, [join(root, "scripts/addon-catalog.mjs"), stage], { stdio: "inherit" });
  const helper = "build/native/windows/vain-runner.exe";
  if (process.platform === "win32") {
    await mkdir(dirname(join(stage, helper)), { recursive: true });
    await cp(join(root, helper), join(stage, helper), { errorOnExist: true, force: false });
  }
  const hashes = [];
  for (const cwd of [stage, join(stage, "packages/sdk")]) {
    const [{ filename, files }] = JSON.parse(npm([
      "pack", "--ignore-scripts", "--json", "--pack-destination", output,
    ], { cwd, encoding: "utf8" }));
    if (!/^vain(?:-sdk)?-\d+\.\d+\.\d+\.tgz$/.test(filename)) throw new Error("Unexpected tarball name");
    if (cwd === stage) {
      const entries = new Set(files.map(({ path }) => path.replaceAll("\\", "/")));
      for (const file of ["manual.json", "build/product-index.json", "build/core/manual.js", "build/addon-catalog.json",
        ...(process.platform === "win32" ? [helper] : [])]) {
        if (!entries.has(file)) throw new Error(`Missing package asset: ${file}`);
      }
    } else if (!files.some(({ path }) => path === "README.md")) throw new Error("Missing SDK package README.md");
    hashes.push(`${createHash("sha256").update(await readFile(join(output, filename))).digest("hex")}  ${filename}`);
  }
  const checksums = hashes.join("\n") + "\n";
  await writeFile(join(output, "SHA256SUMS"), checksums, { flag: "wx" });
  await cp(join(root, "scripts/install-release.sh"), join(output, "install.sh"));
  await cp(join(root, "scripts/install-release.ps1"), join(output, "install.ps1"));
  await cp(join(root, "scripts/release-artifacts.mjs"), join(output, "release-artifacts.mjs"));
  if (process.platform !== "win32") await chmod(join(output, "install.sh"), 0o755);
  process.stdout.write(checksums);
} finally {
  await rm(stage, { recursive: true, force: true });
}
