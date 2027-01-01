import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function npm(args, options) {
  if (process.platform !== "win32") return execFileSync("npm", args, options);
  // Don't interpolate arguments into cmd.exe or execute .cmd through a shell.
  const dirs = [dirname(process.execPath), ...(process.env.PATH ?? "").split(";").filter(Boolean)];
  const cli = dirs.map(dir => join(dir, "node_modules", "npm", "bin", "npm-cli.js")).find(existsSync);
  if (!cli) throw new Error("npm-cli.js not found beside Node.js or a PATH entry; install Node.js with npm.");
  return execFileSync(process.execPath, [cli, ...args], options);
}

export function verifyRelease(directory) {
  const manifest = join(directory, "SHA256SUMS");
  if (!lstatSync(manifest).isFile() || lstatSync(manifest).size > 4096) throw new Error("Invalid SHA256SUMS");
  const artifacts = {};
  for (const line of readFileSync(manifest, "utf8").trimEnd().split(/\r?\n/)) {
    const match = /^([a-f0-9]{64}) {2}(vain(-sdk)?-(\d+\.\d+\.\d+)\.tgz)$/.exec(line);
    if (!match) throw new Error("Invalid SHA256SUMS entry");
    const [, digest, filename, sdk, version] = match;
    const key = sdk ? "sdk" : "vain";
    if (artifacts[key]) throw new Error("Duplicate release artifact");
    const path = join(directory, filename);
    if (!lstatSync(path).isFile() || createHash("sha256").update(readFileSync(path)).digest("hex") !== digest) {
      throw new Error(`Release checksum mismatch: ${filename}`);
    }
    artifacts[key] = { filename, path, version };
  }
  if (!artifacts.vain) throw new Error("Missing Vain package in SHA256SUMS");
  return artifacts;
}

function isMain() {
  if (typeof import.meta.main === "boolean") return import.meta.main;
  // Early Node 24 versions lack import.meta.main. The loader may canonicalize argv[1].
  if (!process.argv[1]) return false;
  try { return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (isMain()) {
  const [action, ...args] = process.argv.slice(2);
  if (action === "verify" && args.length === 1) {
    // PowerShell 5.1 can decode native stdout using a legacy code page.
    const json = JSON.stringify(verifyRelease(resolve(args[0])));
    console.log(json.replace(/[^\x00-\x7f]/g, unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`));
  }
  else if (action === "npm" && args.length) npm(args, { stdio: "inherit" });
  else throw new Error("Expected verify DIR or npm ARGS");
}
