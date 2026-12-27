import { SplashProvider } from "./build/providers/splash-provider.js";

const provider = new SplashProvider({
  baseUrl: "http://127.0.0.1:8765",
  model: "mlx-community/Qwen4-35B-A3B-4bit",
});

console.log("=== Discovery ===");
const models = await provider.discover();
console.log("Modelos disponíveis:", models.map(m => m.id));

console.log("\n=== Teste de stream ===");
const events = [];
for await (const event of provider.stream({
  model: "mlx-community/Qwen4-35B-A3B-4bit",
  messages: [{ role: "user", content: "Responde apenas: OK" }],
})) {
  events.push(event);
  if (event.type === "delta") {
    process.stdout.write(event.content);
  }
}

console.log("\n\n=== Eventos recebidos ===");
console.log("Tipos:", events.map(e => e.type));
console.log("Total de eventos:", events.length);
