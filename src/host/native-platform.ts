import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type CommandMode = "disabled" | "restricted" | "personal";
export type SandboxBackend = "sandbox-exec" | "bubblewrap" | "appcontainer";
export type RestrictedStatus = "disabled" | "unsupported" | "unavailable" | "probe-passed";
export const hostPlatform = process.platform;
export const macSandbox = "/usr/bin/sandbox-exec";
export const linuxSandbox = "/usr/bin/bwrap";
export const linuxResourceLimiter = "/usr/bin/prlimit";
export const linuxSandboxNode = "/vain-runtime/node";
export const restrictedExecutionTimeoutMs = 60_000;
export const windowsRunner = fileURLToPath(new URL("../native/windows/vain-runner.exe", import.meta.url));

export function windowsRunnerAvailable() {
  try { return lstatSync(windowsRunner).isFile() && realpathSync.native(windowsRunner) === windowsRunner; }
  catch { return false; }
}

export function systemExecutable(path: string) {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022)) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch { return false; }
}

export function commandPlatform(platform = hostPlatform) {
  if (platform === "darwin") return {
    backend: "sandbox-exec" as const, candidate: macSandbox, personal: true, addonProcesses: true,
    probe: "/usr/bin/true", guidance: "Verify macOS sandbox-exec is present and permitted by the host.",
  };
  if (platform === "linux") return {
    backend: "bubblewrap" as const, candidate: linuxSandbox, personal: true, addonProcesses: false,
    probe: linuxSandboxNode, guidance: "Install system Bubblewrap with --disable-userns support and util-linux prlimit, and allow Bubblewrap's namespaces (including under AppArmor).",
  };
  if (platform === "win32") return {
    backend: "appcontainer" as const, candidate: windowsRunner, personal: true, addonProcesses: false,
    probe: "node", guidance: "Windows restricted commands are experimental and require the native runner, local NTFS and a working LPAC runtime. Only Node is supported.",
  };
  return {
    backend: undefined, candidate: undefined, personal: true, addonProcesses: false,
    probe: undefined, guidance: "Use the built-in file tools on this platform.",
  };
}

// Static prerequisite only. A runnable binary does not prove isolation works.
export function restrictedCandidate(host = commandPlatform()) {
  if (!host.candidate) return false;
  if (host.backend === "appcontainer") return windowsRunnerAvailable();
  if (host.backend === "sandbox-exec") {
    try { accessSync(host.candidate, constants.X_OK); return true; } catch { return false; }
  }
  return systemExecutable(host.candidate) && (host.backend !== "bubblewrap" || systemExecutable(linuxResourceLimiter));
}
