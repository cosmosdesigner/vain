import { constants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { commandPlatform, restrictedCandidate } from "../host/native-platform.js";
import { ownerControlled } from "../host/private-state.js";

type Status = "ok" | "warning" | "blocked" | "not-checked";
const check = (status: Status, message: string) => ({ status, message });
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function entry(path: string) {
  try { return await lstat(path); }
  catch (error) { if (!missing(error)) throw error; }
}

async function inspectState(workspace: string, directory: string) {
  const outsideWorkspace = (path: string) => {
    const rel = relative(workspace, path);
    return isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`);
  };
  const configUnchecked = check("not-checked", "Config metadata was not checked.");
  const unsafeLocation = () => ({
    state: check("blocked", "Choose a private --state-dir outside the workspace (including after resolving links)."),
    config: configUnchecked,
  });
  if (!outsideWorkspace(directory)) return unsafeLocation();
  try {
    // A missing state directory is normal; check where its closest existing parent resolves.
    let existing = directory;
    while (!(await entry(existing))) {
      const parent = dirname(existing);
      if (parent === existing) throw new Error("No existing ancestor");
      existing = parent;
    }
    const canonical = await realpath(existing);
    if (!outsideWorkspace(canonical)) return unsafeLocation();
    const info = await lstat(canonical);
    const windows = process.platform === "win32";
    if (!info.isDirectory() || (existing === directory && !windows && !ownerControlled(canonical, info, 0o077))) {
      return {
        state: check("blocked", "Use an owner-controlled state directory with mode 0700 on POSIX or a private ACL on Windows."),
        config: configUnchecked,
      };
    }
    if (!windows) await access(canonical, constants.R_OK | constants.W_OK | constants.X_OK);
    if (existing !== directory) return {
      state: check("ok", "State does not exist yet. Doctor leaves it absent; a normal launch can create it."),
      config: check("ok", "No config file is needed to start in an unbound workspace."),
    };
    const state = windows
      ? check("not-checked", "State directory exists. Verify its private Windows ACL before launch; offline doctor did not check it.")
      : check("ok", "State directory is owner-controlled and private.");
    const file = join(canonical, "config.json");
    const meta = await entry(file);
    const config = !meta ? check("ok", "No config.json. An explicit catalogue is optional.")
      : !meta.isFile() || meta.nlink !== 1 || meta.size > 64 * 1024 || (!windows && !ownerControlled(file, meta, 0o022))
        ? check("blocked", "Review config.json locally: it must be a small (≤64 KiB), owner-controlled regular file without links.")
        : check("not-checked", "Config file found. Compare it locally with vain.config.example.json if startup rejects it; contents were not read.");
    return { state, config };
  } catch {
    return {
      state: check("blocked", "Check that the state directory (or its closest existing parent) is accessible and writable and that links resolve."),
      config: configUnchecked,
    };
  }
}

export async function offlineDoctor(directory: string, requestedProfile: "personal" | "work" | undefined) {
  const sqlite = await import("node:sqlite").then(({ DatabaseSync }) => typeof DatabaseSync === "function", () => false);
  const supported = Number(process.versions.node.split(".")[0]) >= 24 && sqlite;
  const workspace = await (async () => {
    try {
      const cwd = await realpath(process.cwd());
      await access(cwd, constants.R_OK | (process.platform === "win32" ? 0 : constants.X_OK));
      return cwd;
    } catch { return undefined; }
  })();
  const storage = workspace === undefined ? {
    state: check("not-checked", "State metadata requires an accessible workspace."),
    config: check("not-checked", "Config metadata requires an accessible workspace."),
  } : await inspectState(workspace, directory);
  const host = commandPlatform();
  const candidate = restrictedCandidate(host);
  return {
    mode: "offline",
    runtime: { node: process.version, platform: process.platform, arch: process.arch, sqlite, supported },
    requestedProfile: requestedProfile ?? null,
    checks: {
      runtime: supported ? check("ok", "Node 24 or later with node:sqlite is present.")
        : check("blocked", "Use Node 24 or later with node:sqlite, then rerun vain doctor --offline."),
      terminal: process.stdin.isTTY && process.stdout.isTTY
        ? check("ok", "Standard input and output are interactive terminals.")
        : check("warning", "Run Vain in an interactive terminal with input and output attached. This report works with pipes."),
      workspace: workspace !== undefined ? check("ok", "Current directory is accessible. Git is not required.")
        : check("blocked", "Change to an accessible workspace directory and retry."),
      ...storage,
      profile: check("not-checked", "No binding was read or changed. Launch without --profile to keep an existing binding or start in local mode if unbound."),
      restrictedExecution: candidate
        ? check("not-checked", `Found the ${host.backend} prerequisite; sandbox execution was not tested.`)
        : check("warning", `Restricted command prerequisites are unavailable. ${host.guidance} There is no unrestricted fallback.`),
      models: check("not-checked", "No provider or login was contacted. For a first local run, use /models to look for models already installed on local Ollama."),
    },
  };
}
