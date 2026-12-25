import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ToolError, type ToolResult } from "../core/coding-turn.js";
import type { PortableReadResult } from "../sdk/index.js";
import { brokerLimit, frame, frames, jsonValue, payloadLimit, protocol, toolResult, wallMs } from "../extension-runner/protocol.js";
import { addonError, fields, object, relativePath } from "./addon-package.js";

const entry = new URL("../extension-runner/worker.js", import.meta.url);
const codes = {
  addon_timeout: "Add-on exceeded its execution time limit",
  addon_runtime: "Add-on failed in the isolated runtime",
  addon_result: "Add-on returned an invalid or oversized result",
};

/** One guest per child. A child is never kept idle or shared across calls. */
export async function runAddon(options: {
  source: string; name: string; args: Record<string, unknown>; signal: AbortSignal;
  read(path: string): PortableReadResult; started(): void;
}): Promise<ToolResult> {
  const { source, name, args, signal } = options;
  signal.throwIfAborted();
  if (!jsonValue(args)) return addonError("addon_arguments", "Invalid add-on arguments");
  let request: string;
  try { frame(args, payloadLimit); request = frame({ v: protocol, type: "invoke", source, name, args }); }
  catch { return addonError("addon_arguments", "Add-on invocation exceeds the payload limit"); }
  const child = spawn(process.execPath, ["--max-old-space-size=48", fileURLToPath(entry)], {
    cwd: fileURLToPath(new URL(".", entry)),
    env: {},
    stdio: ["pipe", "pipe", "ignore"],
  });
  options.started();
  let abort!: () => void;
  let timer!: NodeJS.Timeout;
  const stop = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason ?? new Error("Cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    timer = setTimeout(() => reject(addonFailure("addon_timeout")), wallMs);
    child.once("error", () => reject(addonFailure("addon_runtime")));
    child.stdin.on("error", () => reject(addonFailure("addon_runtime")));
  });
  const readResults = async () => {
    let count = 0;
    for await (const response of frames(child.stdout, payloadLimit)) {
      if (!object(response) || response.v !== protocol) break;
      if (response.type === "read" && fields(response, ["v", "type", "id", "path"]) &&
          response.id === ++count && count <= brokerLimit && relativePath(response.path)) {
        const data = options.read(response.path);
        let reply: string;
        try { reply = frame({ v: protocol, type: "reply", id: count, data }, payloadLimit); }
        catch { return addonError("addon_payload", "Read result exceeds the broker payload limit"); }
        child.stdin.write(reply);
      } else if (response.type === "result" && fields(response, ["v", "type", "data"]) && toolResult(response.data)) {
        try { frame(response, payloadLimit); } catch { throw addonFailure("addon_result"); }
        return response.data;
      } else if (response.type === "error" && fields(response, ["v", "type", "code"]) &&
          typeof response.code === "string" && Object.hasOwn(codes, response.code)) {
        throw addonFailure(response.code as keyof typeof codes);
      } else if (response.type === "read") {
        return addonError("capability_denied", "Invalid or out-of-scope add-on read request");
      } else break;
    }
    return addonError("addon_protocol", "Add-on worker ended without a valid result");
  };
  try {
    child.stdin.write(request);
    return await Promise.race([readResults(), stop]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    child.kill("SIGKILL");
    child.stdin.destroy();
    child.stdout.destroy();
  }
}

function addonFailure(code: keyof typeof codes) { return new ToolError(code, codes[code]); }
