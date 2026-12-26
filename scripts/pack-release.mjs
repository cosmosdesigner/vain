import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

if (process.argv.length !== 3) throw new Error("Usage: pnpm run pack:release /path/to/new-release-dir");
const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(process.argv[2]);
const forbidden = new Set(["/", dirname(root), root, process.cwd(), homedir()]);
if (forbidden.has(output) || root.startsWith(`${output}/`) || output.startsWith(`${root}/`)) {
  throw new Error("Release output must be a separate, non-parent directory");
}
try {
  const entries = await import("node:fs/promises").then(({ readdir }) => readdir(output));
  if (entries.length) throw new Error("Release output must be new or empty");
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}
await mkdir(output, { mode: 0o700, recursive: true });
const stage = await mkdtemp(join(dirname(output), ".vain-build-"));
try {
  for (const file of ["src", "tsconfig.json", "package.json", "manual.json", "packages/sdk/tsconfig.json",
    "packages/sdk/package.json", "release.md", "daily-interface.md", "add-ons.md", "vain.config.example.json"]) {
    await cp(join(root, file), join(stage, file), { recursive: true });
  }
  await symlink(join(root, "node_modules"), join(stage, "node_modules"), "dir");
  for (const project of ["tsconfig.json", "packages/sdk/tsconfig.json"]) {
    execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", project], { cwd: stage, stdio: "inherit" });
  }
  await chmod(join(stage, "build/terminal/cli.js"), 0o755);
  execFileSync(process.execPath, [join(root, "scripts/knowledge-index.mjs"), stage], { stdio: "inherit" });
  execFileSync(process.execPath, [join(root, "scripts/addon-catalog.mjs"), stage], { stdio: "inherit" });
  const hashes = [];
  for (const cwd of [stage, join(stage, "packages/sdk")]) {
    const [{ filename }] = JSON.parse(execFileSync("npm", [
      "pack", "--ignore-scripts", "--json", "--pack-destination", output,
    ], { cwd, encoding: "utf8" }));
    if (cwd === stage) {
      const entries = execFileSync("tar", ["-tzf", join(output, filename)], { encoding: "utf8" }).split("\n");
      for (const file of ["manual.json", "build/product-index.json", "build/core/manual.js", "build/addon-catalog.json"]) {
        if (!entries.includes(`package/${file}`)) throw new Error(`Missing package asset: ${file}`);
      }
    }
    hashes.push(`${createHash("sha256").update(await readFile(join(output, filename))).digest("hex")}  ${filename}`);
  }
  const checksums = hashes.join("\n") + "\n";
  await writeFile(join(output, "SHA256SUMS"), checksums, { flag: "wx" });
  await cp(join(root, "scripts/install-release.sh"), join(output, "install.sh"));
  await chmod(join(output, "install.sh"), 0o755);
  process.stdout.write(checksums);
} finally {
  await rm(stage, { recursive: true, force: true });
}
