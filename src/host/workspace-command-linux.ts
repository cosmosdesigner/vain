import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { Worker } from "node:worker_threads";
import { linuxResourceLimiter, linuxSandbox, linuxSandboxNode, systemExecutable } from "./native-platform.js";

async function snapshotWorker(root: string, directory: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./workspace-snapshot-worker-linux.js", import.meta.url), {
    env: {}, execArgv: [], workerData: { root, directory },
  });
  const abort = () => { void worker.terminate().catch(() => undefined); };
  try {
    await new Promise<void>((complete, fail) => {
      worker.once("error", fail);
      worker.once("exit", () => fail(signal.aborted ? signal.reason : new Error("Snapshot worker exited")));
      worker.once("message", (value: unknown) => {
        if (value !== "complete") fail(new Error("Snapshot did not complete"));
        else complete();
      });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", abort);
    // Let synchronous descriptor finally blocks run on normal completion;
    // Node drains Worker-tracked file descriptors on a forced termination.
    await worker.terminate();
  }
}

export async function linuxRestrictedLaunch(root: string, directory: string, command: string, args: string[],
  env: NodeJS.ProcessEnv, signal: AbortSignal) {
  if (!systemExecutable(linuxResourceLimiter) || !systemExecutable(linuxSandbox)) {
    throw new Error("Trusted Bubblewrap and prlimit are required");
  }
  const cwd = relative(root, directory);
  if (isAbsolute(cwd) || cwd === ".." || cwd.startsWith(`..${sep}`)) throw new Error("Invalid Linux sandbox cwd");
  const inside = (parent: string, child: string) => {
    const path = relative(parent, child);
    return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
  };
  const node = realpathSync(process.execPath);
  const temporary = lstatSync("/tmp");
  if (!temporary.isDirectory() || temporary.uid !== 0 || ((temporary.mode & 0o022) && !(temporary.mode & 0o1000))) {
    throw new Error("Cannot establish a trusted snapshot staging parent");
  }
  if (inside(root, "/tmp")) throw new Error("Workspace overlaps the snapshot staging area");
  if (inside(root, node)) {
    throw new Error("Node executable is in the workspace");
  }
  // Distros with separately installed npm need its system packages, never a user toolchain tree.
  const runtime = ["/usr/bin", "/usr/lib", "/usr/lib64", "/usr/lib32", "/bin", "/lib", "/lib64", "/lib32",
    "/usr/share/nodejs", "/usr/share/node_modules"].filter((path) => existsSync(path)).flatMap((path) => {
    const canonical = realpathSync(path);
    if (inside(root, canonical) || inside(canonical, root)) throw new Error("Workspace overlaps the system runtime");
    return lstatSync(path).isSymbolicLink() ? ["--symlink", canonical, path] : ["--ro-bind", path, path];
  });
  const snapshot = mkdtempSync("/tmp/vain-snapshot-");
  const cleanup = () => rmSync(snapshot, { recursive: true, force: true });
  try {
    await snapshotWorker(root, snapshot, signal);
    if (!lstatSync(join(snapshot, cwd)).isDirectory()) throw new Error("Snapshot cwd missing");
    Object.assign(env, { PATH: "/vain-runtime:/usr/bin:/bin", HOME: "/nonexistent", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" });
    return {
      executable: linuxResourceLimiter, cwd: "/", cleanup, statusPipe: "linux" as const,
      // These hard limits survive exec/fork and cannot be raised inside the sandbox.
      // RLIMIT_NPROC is deliberately omitted: it is a host UID quota, not an isolated tree limit.
      argv: ["--as=17179869184:17179869184", "--cpu=30:31", "--nofile=256:256", "--fsize=16777216:16777216",
        "--core=0:0", "--", linuxSandbox,
        "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
        "--info-fd", "3", ...runtime, "--ro-bind", node, linuxSandboxNode,
        "--dev", "/dev", "--proc", "/proc", "--remount-ro", "/proc", "--remount-ro", "/dev",
        "--ro-bind", snapshot, "/workspace", "--remount-ro", "/",
        "--chdir", join("/workspace", cwd), "--", command, ...args],
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
