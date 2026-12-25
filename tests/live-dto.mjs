import { OllamaProvider } from "../build/providers/ollama-provider.js";
import { LlamaServerProvider } from "../build/providers/llama-server-provider.js";
import { acceptDto, makeDtoFixture } from "./dto-acceptance.mjs";

const [model, backend = "ollama", baseUrl] = process.argv.slice(2);
if (!model || !["ollama", "llama"].includes(backend)) throw new Error("Usage: node tests/live-dto.mjs MODEL [ollama|llama] [LOOPBACK_URL]");
const provider = backend === "ollama" ? new OllamaProvider({ baseUrl }) : new LlamaServerProvider({ baseUrl });
if (!["127.0.0.1", "[::1]"].includes(provider.baseUrl.hostname)) throw new Error("Use a loopback model server");
const directory = await makeDtoFixture();
console.log(JSON.stringify({ backend, destination: provider.baseUrl.origin, model, directory }));
const { turn, diff, results } = await acceptDto(directory, provider, model, {
  onEvent(event) {
    if (event.type === "tool-call") console.log(JSON.stringify({ event: event.type, name: event.data.toolName }));
    if (event.type === "tool-result") {
      const { path, command, exitCode, code } = JSON.parse(event.data.result);
      console.log(JSON.stringify({ event: event.type, path, command, exitCode, code }));
    }
    if (event.type === "error" || event.type === "complete") console.log(JSON.stringify(event.data));
  },
});
console.log(JSON.stringify({ turn, diff, test: results.findLast(({ command }) => command === "npm")?.stdout }, null, 2));
