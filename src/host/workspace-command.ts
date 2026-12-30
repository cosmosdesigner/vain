import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { PreparedTool, ToolResult } from "../core/coding-turn.js";
import { ToolError } from "../core/tool-error.js";
import type { Workspace } from "./workspace.js";
import { sandboxSecrets, sandboxSensitivePath } from "./workspace-path-policy.js";

export type CommandMode = "disabled" | "restricted" | "personal";
const sandbox = "/usr/bin/sandbox-exec";
const outputLimit = 8192; // per channel, in bytes

function commandPath() {
  return [...new Set([dirname(realpathSync(process.execPath)), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"])];
}

function macPolicy(root: string) {
  // Default deny, no network/mach services, no ordinary file writes. Runtime
  // reads are limited to system libraries and selected toolchain directories.
  const runtime = dirname(realpathSync(process.execPath));
  const nodeModules = join(dirname(runtime), "lib", "node_modules");
  const directories = [...new Set([root, runtime, nodeModules, "/usr/bin", "/bin", "/usr/lib",
    "/System/Library", "/Library/Apple/usr/lib", "/usr/share"])];
  return `(version 1)
(deny default)
(allow process-fork process-exec)
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read* file-map-executable ${directories.map((path) => `(subpath ${JSON.stringify(path)})`).join(" ")}
  (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))
; libignition needs to open the root directory for dyld startup (not its subtree).
(allow file-read* (literal "/"))
(allow file-write-data (literal "/dev/null"))
(deny file-read-data file-map-executable (regex #"${sandboxSensitivePath}"))
(deny network*)`;
}

// A distinct, opt-in sandbox for one approved executable. The env-based Node
// test runner may fork and exec only the host's exact Node binary; other
// add-on processes cannot fork. No shell, inherited environment, workspace
// writes, network or unrestricted fallback.
function addonPolicy(root: string, executable: string, args: readonly string[], metadata?: string) {
  const nodeRunner = executable === "/usr/bin/env" && args.length === 2 && args[0] === "node" && args[1] === "--test";
  const node = nodeRunner ? realpathSync(process.execPath) : undefined;
  const nodeProcessRules = node ? `(allow process-fork)\n(allow process-exec (literal ${JSON.stringify(node)}))` : "";
  const nodeFileRules = node ? `(literal ${JSON.stringify(node)})` : "";
  const allowed = metadata ? `(require-not (subpath ${JSON.stringify(join(root, metadata))}))` : "";
  const excluded = `(regex #"${sandboxSensitivePath}")`;
  return `(version 1)
(deny default)
${nodeProcessRules}
(allow process-exec (literal ${JSON.stringify(executable)}))
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read* (subpath ${JSON.stringify(root)}) (literal "/") (literal "/dev/null") (literal "/dev/urandom")
  (subpath "/usr/lib") (subpath "/usr/share") (subpath "/System/Library")
  (subpath "/Library/Developer/CommandLineTools/usr") ${nodeFileRules} (literal ${JSON.stringify(executable)}))
(allow file-map-executable (literal ${JSON.stringify(executable)}) ${node ? `(literal ${JSON.stringify(node)})` : ""}
  (subpath "/usr/lib")
  (subpath "/System/Library") (subpath "/Library/Developer/CommandLineTools/usr/lib"))
(allow file-write-data (literal "/dev/null"))
(deny file-read-data (regex #"${sandboxSecrets}") ${allowed ? `(require-all ${excluded} ${allowed})` : excluded})
(deny network*)`;
}

export function prepareCommand(workspace: Workspace, mode: CommandMode, options: { command: string; args: string[]; cwd?: string },
  addon?: { metadata?: string }): PreparedTool {
  const { command, args, cwd = "." } = options;
  const directory = workspace.locate(cwd);
  if (!lstatSync(directory).isDirectory()) throw new ToolError("invalid_cwd", "Command cwd is not a directory");
  const target = { command, args, cwd: directory, mode };
  return {
    request: { capabilityType: "run", commandName: command, pathPattern: directory },
    target,
    async execute(signal, output) {
      const failed = (code: string, message: string): ToolResult => ({
        ok: false, code, message, ...target, exitCode: null, signal: null, stdout: "", stderr: "",
      });
      if (mode === "disabled" || process.platform === "win32") return failed("command_unavailable", "Command execution is disabled or unsupported on this platform");
      if (mode === "restricted") {
        if (process.platform !== "darwin") return failed("sandbox_unavailable", "Restricted commands require macOS sandbox-exec; no unrestricted fallback");
        try { accessSync(sandbox, constants.X_OK); }
        catch { return failed("sandbox_unavailable", "macOS sandbox-exec is unavailable; no unrestricted fallback"); }
      }
      const verifiedCwd = workspace.locate(cwd);
      if (verifiedCwd !== directory || !lstatSync(verifiedCwd).isDirectory()) return failed("stale_cwd", "Command working directory changed");
      signal.throwIfAborted();
      const env: NodeJS.ProcessEnv = {
        PATH: commandPath().join(delimiter),
        HOME: "/var/empty", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8",
        npm_config_update_notifier: "false", npm_config_logs_max: "0",
      };
      if (addon) {
        if (mode !== "restricted" || realpathSync(command) !== command || lstatSync(command).uid !== 0) {
          return failed("command_unavailable", "Expected a system executable");
        }
        env.PATH = command === "/usr/bin/env" && args.length === 2 && args[0] === "node" && args[1] === "--test"
          ? [...new Set([dirname(realpathSync(process.execPath)), "/usr/bin", "/bin"])].join(delimiter)
          : "/usr/bin:/bin";
      }
      return new Promise<ToolResult>((complete) => {
        const child = spawn(mode === "restricted" ? sandbox : command,
          mode === "restricted" ? ["-p", addon ? addonPolicy(workspace.root, command, args, addon.metadata) :
            macPolicy(workspace.root), command, ...args] : args,
          { cwd: directory, env, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"] });
        const buffers = {
          stdout: { decoder: new StringDecoder("utf8"), text: "", size: 0, truncated: false },
          stderr: { decoder: new StringDecoder("utf8"), text: "", size: 0, truncated: false },
        };
        let spawnError: string | undefined;
        let cleanupError: string | undefined;
        let cancelled = false;
         let closed = false;
        let exitCode: number | null = null;
        let exitSignal: NodeJS.Signals | null = null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const killGroup = (sig: NodeJS.Signals) => {
          if (!child.pid) return;
          try { process.kill(-child.pid, sig); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") cleanupError = "Could not signal the process group";
          }
        };
        const stop = () => {
          if (cancelled) return;
          cancelled = true;
          killGroup("SIGTERM");
          timer = setTimeout(() => {
            timer = undefined;
            killGroup("SIGKILL");
            child.stdout.destroy();
            child.stderr.destroy();
             if (closed) finish();
          }, 300);
        };
        let finished = false;
        const finish = () => {
          if (finished || timer) return;
          finished = true;
          signal.removeEventListener("abort", stop);
          for (const channel of ["stdout", "stderr"] as const) {
            const buffer = buffers[channel];
            const tail = buffer.decoder.end();
            if (tail) { buffer.text += tail; output(channel, tail); }
          }
          const code = cleanupError ? "process_cleanup_failed" : cancelled ? "cancelled" : spawnError
            ? "spawn_error" : exitCode === 0 ? undefined : "nonzero_exit";
          complete({ ok: !code, code, ...target, exitCode, signal: exitSignal,
            stdout: buffers.stdout.text, stderr: buffers.stderr.text,
            truncated: { stdout: buffers.stdout.truncated, stderr: buffers.stderr.truncated },
            message: cleanupError ?? spawnError });
        };
        for (const channel of ["stdout", "stderr"] as const) {
          child[channel].on("data", (chunk: Buffer) => {
            const buffer = buffers[channel];
            const remaining = outputLimit - buffer.size;
            if (chunk.length > remaining) buffer.truncated = true;
            const kept = chunk.subarray(0, remaining);
            buffer.size += kept.length;
            const text = buffer.decoder.write(kept);
            if (text) { buffer.text += text; output(channel, text); }
          });
        }
        child.once("error", (error: NodeJS.ErrnoException) => {
          spawnError = `Could not launch command (${error.code ?? "unknown error"})`;
        });
        child.once("exit", (status, sig) => {
           exitCode = status;
          exitSignal = sig;
          // A repository script must not leave unattended children holding pipes.
          if (!cancelled) killGroup("SIGKILL");
        });
         child.once("close", (status, sig) => {
           closed = true;
          exitCode = spawnError ? null : status;
          exitSignal = spawnError ? null : sig;
          finish();
        });
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) stop();
      });
    },
  };
}
