/// <reference lib="dom" />
/// <reference lib="dom.asynciterable" />
import { newQuickJSAsyncWASMModule } from "quickjs-emscripten";
import { brokerLimit, cpuMs, frame, frames, jsonValue, payloadLimit, protocol, toolResult } from "./protocol.js";

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const input = frames(process.stdin);
const send = (value: unknown) => new Promise<void>((resolve, reject) => {
  process.stdout.write(frame(value, payloadLimit), (error) => error ? reject(error) : resolve());
});

async function run() {
  const { value: start } = await input.next();
  if (!object(start) || Object.keys(start).length !== 5 || start.v !== protocol || start.type !== "invoke" ||
      typeof start.source !== "string" || Buffer.byteLength(start.source) > 256 * 1024 ||
      typeof start.name !== "string" || !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(start.name) ||
      !object(start.args) || !jsonValue(start.args)) throw new Error("protocol");
  frame(start.args, payloadLimit);
  const wasm = await newQuickJSAsyncWASMModule();
  using runtime = wasm.newRuntime();
  runtime.setMemoryLimit(8 * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);
  let interrupted = false;
  const deadline = performance.now() + cpuMs;
  runtime.setInterruptHandler(() => interrupted ||= performance.now() > deadline);
  using vm = runtime.newContext();
  let invoking = false;
  let count = 0;
  using read = vm.newAsyncifiedFunction("vainBroker", async (handle) => {
    if (!invoking || ++count > brokerLimit || vm.typeof(handle) !== "string") throw new Error("Broker unavailable");
    const raw = vm.getString(handle);
    if (Buffer.byteLength(raw) > payloadLimit) throw new Error("Request too large");
    const request: unknown = JSON.parse(raw);
    if (!object(request) || !jsonValue(request)) throw new Error("Invalid broker request");
    await send({ v: protocol, type: "request", id: count, request });
    const { value: reply } = await input.next();
    if (!object(reply) || Object.keys(reply).length !== 4 || reply.v !== protocol || reply.type !== "reply" ||
        reply.id !== count || !object(reply.data) || !jsonValue(reply.data)) throw new Error("Invalid broker reply");
    return vm.newString(frame(reply.data, payloadLimit).trimEnd());
  });
  vm.setProp(vm.global, "__vainRead", read);
  const bootstrap = vm.evalCode(`
    const __vainInvoke = ((broker, parse, stringify, freeze) => {
      const request = data => parse(broker(stringify(data)));
      const host = freeze({
        capability: query => request({ op: "capability", query }).available === true,
        read: path => request({ op: "read", path }),
        search: (path, query) => request({ op: "search", path, query }),
        process: () => request({ op: "process" }),
        storage: freeze({
          get: key => request({ op: "get", key }).value,
          set: (key, value) => { request({ op: "set", key, value }); },
        }),
      });
      return (name, json) => {
        const result = globalThis.vainAddon.invoke(name, parse(json), host);
        const serialized = result !== null && typeof result === "object" ? stringify(result) : undefined;
        return typeof serialized === "string" && serialized.length <= ${payloadLimit} ? serialized : undefined;
      };
    })(globalThis.__vainRead, JSON.parse, JSON.stringify, Object.freeze);
    delete globalThis.__vainRead;
  `, "vain-sdk.js", { type: "global" });
  if (bootstrap.error) { bootstrap.error.dispose(); throw new Error("runtime"); }
  bootstrap.value.dispose();
  const loaded = vm.evalCode(start.source, "addon.js", { type: "global" });
  if (loaded.error) {
    loaded.error.dispose();
    await send({ v: protocol, type: "error", code: interrupted ? "addon_timeout" : "addon_runtime" });
    return;
  }
  loaded.value.dispose();
  invoking = true;
  const call = await vm.evalCodeAsync(`__vainInvoke(${JSON.stringify(start.name)}, ${JSON.stringify(JSON.stringify(start.args))})`,
    "vain-invoke.js", { type: "global" });
  invoking = false;
  if (call.error) {
    call.error.dispose();
    await send({ v: protocol, type: "error", code: interrupted ? "addon_timeout" : "addon_runtime" });
    return;
  }
  using result = call.value;
  if (interrupted || performance.now() > deadline) {
    await send({ v: protocol, type: "error", code: "addon_timeout" });
    return;
  }
  let data: unknown;
  if (vm.typeof(result) === "string") {
    const serialized = vm.getString(result);
    if (Buffer.byteLength(serialized) <= payloadLimit) {
      try { data = JSON.parse(serialized); } catch { /* malformed serialization */ }
    }
  }
  if (!toolResult(data)) {
    await send({ v: protocol, type: "error", code: "addon_result" });
    return;
  }
  const response = { v: protocol, type: "result", data };
  try { frame(response, payloadLimit); }
  catch { await send({ v: protocol, type: "error", code: "addon_result" }); return; }
  await send(response);
}

try { await run(); }
catch { await send({ v: protocol, type: "error", code: "addon_runtime" }).catch(() => {}); }
finally { process.stdin.destroy(); }
