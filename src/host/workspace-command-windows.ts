import { realpathSync, rmSync } from "node:fs";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { windowsRunner, windowsRunnerAvailable } from "./native-platform.js";

const failureStages = new Set([
  "runner-start", "runner-exception", "watchdog", "system-directories", "arguments", "stage-parent-acl", "stage-parent-open",
  "stage-parent-pin", "profile-id", "profile-create", "profile-sid", "directory-path", "directory-parent",
  "directory-sid", "directory-acl", "directory-create", "stage-open", "stage-pin", "stage-volume", "stage-acl",
  "snapshot-limit", "snapshot-open", "snapshot-pin", "snapshot-volume", "snapshot-create", "snapshot-enumerate",
  "snapshot-read", "snapshot-size", "snapshot-write", "runtime-directory", "runtime-open", "runtime-pin", "runtime-links",
  "runtime-limit", "runtime-create", "runtime-read", "runtime-size", "runtime-write", "probe-file-create",
  "probe-file-write", "job-create", "job-limits-set", "job-limits-query", "job-limits-mismatch", "stdio", "attribute-list",
  "attribute-handles", "attribute-job", "attribute-container", "attribute-lpac", "probe-create-process",
  "command-create-process", "job-membership", "token-open", "token-appcontainer", "token-lpac", "token-sid",
  "token-capabilities", "process-resume", "status-write", "process-wait", "process-exit", "job-terminate", "job-drain",
  "probe-timeout", "probe-arguments", "probe-cwd-read", "probe-file-read", "probe-source-allowed",
  "probe-source-unverified", "probe-write-allowed", "probe-write-unverified", "probe-create-allowed",
  "probe-create-unverified", "probe-loopback-allowed", "probe-loopback-unverified", "probe-loopback-timeout",
  "probe-runtime-exit", "probe-runtime-loader", "stage-cleanup", "launcher-environment", "launcher-profile-token",
  "launcher-profile-directory", "launcher-local-appdata", "launcher-roaming-appdata", "guest-directory", "probe-environment",
  "probe-guest-create-allowed", "probe-guest-create-unverified",
]);

function decodeHexProbeOutput(line: string) {
  const hex = line.slice("probe-output:".length, -1);
  if (!hex) return "";
  const text = Buffer.from(hex, "hex").toString("utf8")
    .replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return text.slice(0, 400);
}

export function windowsRunnerFailure(info: string) {
  const match = /^(?:ready\n)?failure:([a-z-]{1,32}):(0|[1-9]\d{0,9})\n((?:probe-output:(?:[0-9a-f]{2}){0,1024}\n))?$/.exec(info);
  if (!match || match[0] !== info || !failureStages.has(match[1]) || Number(match[2]) > 0xffffffff) return;
  const detail = match[3] ? decodeHexProbeOutput(match[3]) : "";
  return `Windows restricted runner stage: ${match[1]}${match[2] === "0" ? "" : ` (Win32 ${match[2]})`}.${detail ? ` Guest output: ${detail}` : ""}`;
}

class WindowsLaunchFailure extends Error {}

export function windowsLaunchFailure(error: unknown) {
  return error instanceof WindowsLaunchFailure ? error.message : "Windows restricted runner stage: launch-preparation.";
}

export function windowsRunnerEnvironment(): NodeJS.ProcessEnv {
  // Native code resolves bootstrap folders; never forward the caller's profile
  // variables or other host environment values to the helper.
  return { SystemRoot: process.env.SystemRoot };
}

export function replaceWindowsWorkspaceFile(target: string, stage: string) {
  if (!windowsRunnerAvailable()) return false;
  try {
    execFileSync(windowsRunner, ["--replace-file", target, stage], {
      cwd: realpathSync.native(tmpdir()), windowsHide: true, timeout: 5000, stdio: "ignore",
      env: { SystemRoot: process.env.SystemRoot },
    });
    return true;
  } catch { return false; }
}

export async function windowsCommandLaunch(root: string, directory: string, mode: "restricted" | "personal",
  command: string, args: string[], signal: AbortSignal) {
  const resolvePath = (path: string, stage: "host-runtime-path" | "host-temp-path") => {
    try { return realpathSync.native(path); }
    catch { throw new WindowsLaunchFailure(`Windows restricted runner stage: ${stage}.`); }
  };
  const node = resolvePath(process.execPath, "host-runtime-path");
  const cwd = relative(root, directory);
  const outside = (path: string) => isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`);
  const launch = { executable: windowsRunner, cwd: resolvePath(tmpdir(), "host-temp-path"), statusPipe: "windows" as const };
  if (outside(cwd) || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(command)) return;
  if (mode === "personal") return { ...launch, argv: ["--personal", directory, node, command, ...args] };
  if (!/^node(?:\.exe)?$/i.test(command) || !outside(relative(root, node)) || !outside(relative(root, launch.cwd))) return;
  const server = createServer(socket => socket.destroy());
  let parent: string | undefined;
  const cleanup = () => {
    server.close();
    if (parent) rmSync(parent, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  };
  try {
    signal.throwIfAborted();
    try {
      server.listen({ host: "127.0.0.1", port: 0, signal });
      await once(server, "listening", { signal });
    } catch { throw new WindowsLaunchFailure("Windows restricted runner stage: host-loopback-listen."); }
    const address = server.address();
    if (!address || typeof address === "string") throw new WindowsLaunchFailure("Windows restricted runner stage: host-loopback-address.");
    const candidate = join(launch.cwd, `vain-run-${randomUUID()}`);
    try {
      execFileSync(windowsRunner, ["--stage-parent", candidate], {
        cwd: launch.cwd, windowsHide: true, timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 1024, env: { SystemRoot: process.env.SystemRoot },
      });
    } catch (error) {
      const { stdout } = error as { stdout?: Buffer };
      throw new WindowsLaunchFailure((Buffer.isBuffer(stdout) && windowsRunnerFailure(stdout.toString("utf8"))) ||
        "Windows restricted runner stage: host-stage-parent.");
    }
    parent = candidate;
    return {
      ...launch, argv: ["--restricted-node", root, cwd.split(sep).join("/") || ".", join(parent, "stage"),
        node, String(address.port), ...args],
      cleanup,
    };
  } catch (error) { cleanup(); throw error; }
}
