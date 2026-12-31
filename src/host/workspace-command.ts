import { spawn } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { delimiter, dirname } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { PreparedTool, ToolResult } from "../core/coding-turn.js";
import { ToolError } from "../core/tool-error.js";
import type { Workspace } from "./workspace.js";
import { commandPlatform, restrictedCandidate, restrictedExecutionTimeoutMs, windowsRunnerAvailable,
  type CommandMode } from "./native-platform.js";
import { macCommandPath, macRestrictedLaunch } from "./workspace-command-macos.js";
import { linuxRestrictedLaunch } from "./workspace-command-linux.js";
import { windowsCommandLaunch, windowsLaunchFailure, windowsRunnerEnvironment, windowsRunnerFailure } from "./workspace-command-windows.js";

export type { CommandMode } from "./native-platform.js";
const outputLimit = 8192; // per channel, in bytes
type Launch = { executable: string; argv: string[]; cwd?: string; cleanup?: () => void; statusPipe?: "linux" | "windows" };

export function prepareCommand(workspace: Workspace, mode: CommandMode, options: { command: string; args: string[]; cwd?: string },
  addon?: { metadata?: string }): PreparedTool {
  const { command, args, cwd = "." } = options;
  const directory = workspace.locate(cwd);
  if (!lstatSync(directory).isDirectory()) throw new ToolError("invalid_cwd", "Command cwd is not a directory");
  const target = { command, args, cwd: directory, mode };
  return {
    request: { capabilityType: "run", commandName: command, pathPattern: directory },
    target,
    async execute(callerSignal, output) {
      const failed = (code: string, message: string): ToolResult => ({
        ok: false, code, message, ...target, exitCode: null, signal: null, stdout: "", stderr: "",
      });
      const host = commandPlatform();
      if (mode === "disabled" || (mode === "personal" && !host.personal)) {
        return failed("command_unavailable", "Command execution is disabled or unsupported on this platform");
      }
      if (host.backend === "appcontainer" && mode === "personal" && !windowsRunnerAvailable()) {
        return failed("command_unavailable", "The Windows Job Object runner is unavailable. No direct process fallback.");
      }
      if (mode === "restricted" && !restrictedCandidate(host)) {
        const evidence = host.backend === "appcontainer" ? " Windows restricted runner stage: runner-unavailable." : "";
        return failed("sandbox_unavailable", `${host.guidance}${evidence} No unrestricted fallback.`);
      }
      if (addon && (mode !== "restricted" || !host.addonProcesses)) {
        return failed("command_unavailable", "Restricted add-on processes are unavailable on this platform");
      }
      const deadline = mode === "restricted" && (host.backend === "appcontainer" || host.backend === "bubblewrap")
        ? AbortSignal.timeout(restrictedExecutionTimeoutMs) : undefined;
      const signal = deadline ? AbortSignal.any([callerSignal, deadline]) : callerSignal;
      const deadlineExpired = () => deadline?.aborted === true && signal.reason === deadline.reason;
      const timeoutMessage = `Restricted command reached the ${restrictedExecutionTimeoutMs / 1000}-second wall-clock limit`;
      const verifiedCwd = workspace.locate(cwd);
      if (verifiedCwd !== directory || !lstatSync(verifiedCwd).isDirectory()) return failed("stale_cwd", "Command working directory changed");
      signal.throwIfAborted();
      const env: NodeJS.ProcessEnv = host.backend === "appcontainer" ? windowsRunnerEnvironment(mode) : {
        PATH: (host.backend === "sandbox-exec" ? macCommandPath() :
          [...new Set([dirname(realpathSync(process.execPath)), "/usr/local/bin", "/usr/bin", "/bin"])]).join(delimiter),
        HOME: "/var/empty", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8",
        npm_config_update_notifier: "false", npm_config_logs_max: "0",
      };
      let launch: Launch | undefined;
      try {
        if (host.backend === "appcontainer") {
          launch = await windowsCommandLaunch(workspace.root, directory, mode, command, args, signal);
          if (!launch) return failed("command_unavailable", "Windows restricted commands only support the host Node runtime.");
          signal.throwIfAborted();
        } else if (mode === "personal") launch = { executable: command, argv: args };
        else if (host.backend === "sandbox-exec") launch = macRestrictedLaunch(workspace.root, command, args, env, addon);
        else if (host.backend === "bubblewrap") {
          launch = await linuxRestrictedLaunch(workspace.root, directory, command, args, env, signal);
          if (workspace.locate(cwd) !== directory) throw new Error("Workspace changed while preparing snapshot");
          signal.throwIfAborted();
        } else return failed("sandbox_unavailable", host.guidance);
      } catch (error) {
        launch?.cleanup?.();
        if (deadlineExpired()) return failed("command_timeout", timeoutMessage);
        signal.throwIfAborted();
        if (host.backend === "appcontainer") return failed("sandbox_unavailable",
          mode === "restricted" ? `${host.guidance} ${windowsLaunchFailure(error)}` : host.guidance);
        if (host.backend !== "bubblewrap") throw error;
        return failed("sandbox_unavailable", "Could not safely prepare the bounded workspace snapshot. No unrestricted fallback.");
      }
      if (!launch) return failed("command_unavailable", "Expected a system executable");
      const { executable, argv, cwd: launchCwd, cleanup, statusPipe } = launch;
      const windows = statusPipe === "windows";
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(executable, argv, {
          cwd: launchCwd ?? directory, env, shell: false, detached: !windows, windowsHide: windows,
          stdio: statusPipe ? [windows ? "pipe" : "ignore", "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        cleanup?.();
        if (windows && mode === "restricted") return failed("sandbox_unavailable",
          `${host.guidance} Windows restricted runner stage: runner-spawn.`);
        throw error;
      }
      return new Promise<ToolResult>((complete) => {
        const stdout = child.stdout!, stderr = child.stderr!;
        let sandboxReady = !statusPipe;
        let windowsExit: number | undefined;
        let windowsTimedOut = false;
        let info = "";
        child.stdio[3]?.on("data", (chunk: Buffer) => {
          if (info.length <= 2048) info += chunk.subarray(0, 2049).toString("utf8");
        });
        child.stdio[3]?.once("end", () => {
          if (windows) {
            sandboxReady = info.startsWith("ready\n");
            windowsTimedOut = info === "ready\ntimeout\n";
            const raw = /^ready\nexit:(\d{1,10})\n$/.exec(info)?.[1];
            if (raw !== undefined && Number(raw) <= 0xffffffff) windowsExit = Number(raw);
          } else {
            try { sandboxReady = Number.isInteger(JSON.parse(info)["child-pid"]); } catch { /* Setup did not complete. */ }
          }
        });
        child.stdin?.on("error", () => { /* Broken watchdog pipe; the helper exit is authoritative. */ });
        const buffers = {
          stdout: { decoder: new StringDecoder("utf8"), text: "", size: 0, truncated: false },
          stderr: { decoder: new StringDecoder("utf8"), text: "", size: 0, truncated: false },
        };
        let spawnError: string | undefined;
        let cleanupError: string | undefined;
        let cancelled = false;
        let limitExpired = false;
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
          limitExpired = deadlineExpired();
          if (windows) child.stdin?.destroy();
          else killGroup("SIGTERM");
          timer = setTimeout(() => {
            timer = undefined;
            if (windows && !closed) {
              if (!child.kill("SIGKILL") && child.exitCode === null && child.signalCode === null) {
                cleanupError = "Could not terminate the Windows Job Object launcher";
              }
            } else if (!windows) killGroup("SIGKILL");
            stdout.destroy();
            stderr.destroy();
            child.stdio[3]?.destroy();
            if (closed) finish();
          }, windows ? 1500 : 300);
        };
        let finished = false;
        const finish = () => {
          if (finished || timer) return;
          finished = true;
          signal.removeEventListener("abort", stop);
          try { cleanup?.(); } catch { cleanupError = "Could not remove the private command snapshot"; }
          for (const channel of ["stdout", "stderr"] as const) {
            const buffer = buffers[channel];
            const tail = buffer.decoder.end();
            if (tail) { buffer.text += tail; output(channel, tail); }
          }
          const timedOut = cancelled ? limitExpired : windowsTimedOut;
          const code = cleanupError ? "process_cleanup_failed" : timedOut ? "command_timeout" : cancelled ? "cancelled"
            : !sandboxReady && mode === "restricted" ? "sandbox_unavailable"
            : spawnError || (!sandboxReady && windows) ? "spawn_error" : exitCode === 0 ? undefined : "nonzero_exit";
          const windowsEvidence = windows && mode === "restricted" && !cancelled
            ? windowsRunnerFailure(info) ?? (code === "sandbox_unavailable"
              ? `Windows restricted runner stage: ${spawnError ? "runner-spawn" : "missing-runner-status"}.` : undefined)
            : undefined;
          const message = cleanupError ?? (timedOut ? timeoutMessage : code === "sandbox_unavailable" ? host.guidance : spawnError);
          complete({ ok: !code, code, ...target, exitCode, signal: exitSignal,
            stdout: buffers.stdout.text, stderr: buffers.stderr.text,
            truncated: { stdout: buffers.stdout.truncated, stderr: buffers.stderr.truncated },
            message: windowsEvidence ? `${message ?? ""} ${windowsEvidence}`.trimStart() : message });
        };
        for (const channel of ["stdout", "stderr"] as const) {
          (channel === "stdout" ? stdout : stderr).on("data", (chunk: Buffer) => {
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
          if (!cancelled && !windows) killGroup("SIGKILL");
        });
        child.once("close", (status, sig) => {
          closed = true;
          if (windows && sandboxReady && !cancelled && (status !== 0 || (windowsExit === undefined && !windowsTimedOut))) {
            cleanupError = "The Windows Job Object launcher did not confirm process exit and cleanup";
          }
          exitCode = windows ? windowsExit ?? null : spawnError || (!sandboxReady && !cancelled) ? null : status;
          exitSignal = windows || spawnError || (!sandboxReady && !cancelled) ? null : sig;
          finish();
        });
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) stop();
      });
    },
  };
}
