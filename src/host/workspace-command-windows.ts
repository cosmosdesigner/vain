import { realpathSync, rmSync } from "node:fs";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { windowsRunner, windowsRunnerAvailable } from "./native-platform.js";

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
  const node = realpathSync.native(process.execPath);
  const cwd = relative(root, directory);
  const outside = (path: string) => isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`);
  const launch = { executable: windowsRunner, cwd: realpathSync.native(tmpdir()), statusPipe: "windows" as const };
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
    server.listen({ host: "127.0.0.1", port: 0, signal });
    await once(server, "listening", { signal });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Windows loopback probe setup failed");
    const candidate = join(launch.cwd, `vain-run-${randomUUID()}`);
    execFileSync(windowsRunner, ["--stage-parent", candidate], {
      cwd: launch.cwd, windowsHide: true, timeout: 5000, stdio: "ignore",
      env: { SystemRoot: process.env.SystemRoot },
    });
    parent = candidate;
    return {
      ...launch, argv: ["--restricted-node", root, cwd.split(sep).join("/") || ".", join(parent, "stage"),
        node, String(address.port), ...args],
      cleanup,
    };
  } catch (error) { cleanup(); throw error; }
}
