import { LlamaServerProvider } from "./llama-server-provider.js";
import { OllamaProvider } from "./ollama-provider.js";
import { SplashProvider } from "./splash-provider.js";
import { OpenAILogin } from "./openai-login.js";
import { readRoundTrip } from "./diagnostic.js";

const request = {
  model: "fixture-model",
  messages: [{ role: "user" as const, content: "Read the fixture and return its marker." }],
  tools: [{ type: "function" as const, function: { name: "read", description: "Read a file", parameters: { type: "object" } } }],
};

async function main() {
  for (const [name, provider] of [
    ["ollama", new OllamaProvider()],
    ["llama-server", new LlamaServerProvider()],
    ["splash", new SplashProvider()],
    ["openai", new OpenAILogin()],
  ] as const) {
    try {
      const models = await provider.discover();
      console.log(JSON.stringify({ provider: name, models: models.map((model) => ({ id: model.id, runtime: model.runtime, template: model.template })) }));
      if (name === "ollama" && models[0]) {
        const configured = new OllamaProvider({ model: models[0].id });
        console.log(JSON.stringify({ provider: name, diagnostic: await readRoundTrip(configured, "tests/fixtures/dto-baseline/template/src/account.ts"), rerun: "pnpm run test:provider" }));
      } else if (name === "llama-server" && models[0]) {
        const configured = new LlamaServerProvider({ model: models[0].id });
        console.log(JSON.stringify({ provider: name, diagnostic: await readRoundTrip(configured, "tests/fixtures/dto-baseline/template/src/account.ts"), rerun: "pnpm run test:provider" }));
      } else if (name === "openai") {
        console.log(JSON.stringify({ provider: name, outcome: "pending sign-in", rerun: "pnpm run test:provider" }));
      }
    } catch (error) {
      console.log(JSON.stringify({ provider: name, outcome: error instanceof Error ? error.message : "unavailable" }));
    }
  }
}
void main();
