import { channel } from "node:diagnostics_channel";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

// Independent of Vain's routing counters. Record attempts, including refused connections.
channel("undici:request:create").subscribe(({ request }) => {
  appendFileSync(process.env.VAIN_TEST_NETWORK_LOG, `${request.method}\n`);
});

// For release PTY cases: deny off-loopback fetch independently of Vain's routing.
// The separate restricted-command test exercises OS-level subprocess enforcement.
const transport = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const { protocol, hostname, pathname } = new URL(input instanceof Request ? input.url : input);
  // Yoga loads its embedded WASM using a data URL, not a network request.
  if (protocol !== "data:" && !["127.0.0.1", "[::1]"].includes(hostname)) {
    appendFileSync(process.env.VAIN_TEST_NETWORK_LOG, "OFF_LOOPBACK_DENIED\n");
    return Promise.reject(new Error("Release replay permits only loopback HTTP"));
  }
  const response = transport(input, init);
  const wireLog = process.env.VAIN_TEST_WIRE_LOG;
  if (!wireLog || pathname !== "/api/chat") return response;
  return response.then((value) => {
    if (value.ok && value.body) void observeOllama(value.clone(), wireLog);
    return value;
  });
};

// Only counts and standard stop categories, never prompts, text or tool arguments.
async function observeOllama(response, path) {
  const summary = { contentFrames: 0, thinkingFrames: 0, toolFrames: 0, done: false, stop: "unknown" };
  try {
    for await (const line of createInterface({ input: Readable.fromWeb(response.body) })) {
      if (!line.trim()) continue;
      const { message, done, done_reason: stop } = JSON.parse(line);
      if (typeof message?.content === "string" && message.content.trim()) summary.contentFrames++;
      if (message?.thinking?.length) summary.thinkingFrames++;
      if (message?.tool_calls?.length) summary.toolFrames++;
      if (done) {
        summary.done = true;
        if (["stop", "length"].includes(stop)) summary.stop = stop;
      }
    }
    appendFileSync(path, `${JSON.stringify(summary)}\n`);
  } catch {
    appendFileSync(path, '{"unreadable":true}\n');
  }
}
