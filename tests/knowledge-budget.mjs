import { createCodingApplication } from "../build/host/coding-application.js";
import { ScriptedProvider } from "../build/providers/scripted-provider.js";
import assert from "node:assert/strict";
import { guidance, inspectionTool } from "../build/core/questions.js";
import { inspector } from "../build/core/knowledge.js";
import { topics, section } from "../build/core/manual.js";

const provider = new ScriptedProvider([[{ type: "delta", content: "OK" }, { type: "complete" }]]);
const app = await createCodingApplication({ workspace: process.cwd(), profile: { kind: "personal" }, provider });
try {
  const result = await app.runTurn({ instruction: "Explica esta função", sessionId: "baseline", model: "scripted" });
  assert.equal(result.status, "completed");
  assert.equal(provider.requests.length, 1);
  const bytes = Buffer.byteLength(JSON.stringify(provider.requests[0]));
  assert.ok(bytes - 2380 <= 400 * 3);
  assert.ok(!JSON.stringify(provider.requests[0]).includes("allowRemoteInference"));
  console.log({ calls: provider.requests.length, bytes, estimatedTokens: Math.ceil(bytes / 3) });
  const reader = inspector({ configured: false, cloud: false, tools: () => [] });
  let max = 0;
  for (const id of topics) {
    for (const alias of section(id).aliases) {
      const text = `${alias} e cria um teste`;
      const schema = inspectionTool(reader, text).definition;
      const extra = JSON.stringify({ guidance: guidance(text, "fixture", "scripted", reader), schema });
      max = Math.max(max, Buffer.byteLength(extra));
    }
  }
  console.log({ maxSingleTopicWithSchemaBytes: max, estimatedTokens: Math.ceil(max / 3) });
  assert.ok(max <= 1500 * 3);
} finally { app.close(); }
