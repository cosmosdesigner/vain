import { assertValid, validateManifest, validateTool, type PortableManifest } from "@vain/sdk";
import { bundle } from "@vain/sdk/bundle";

const manifest = {
  id: "word-count",
  name: "Word Count",
  version: "1.0.0",
  sdkVersion: 1,
  capabilities: [],
  entry: "word-count.js",
  contributions: {
    tools: [{
      name: "count_words",
      description: "Count whitespace-separated words in supplied text.",
      inputSchema: {
        type: "object", properties: { text: { type: "string" } },
        required: ["text"], additionalProperties: false,
      },
    }],
    commands: [],
  },
} satisfies Omit<PortableManifest, "entrySha256">;

// The portable guest has no SDK imports or host permissions.
const guest = String.raw`globalThis.vainAddon = {
  invoke(name, input) {
    if (name !== "count_words" || typeof input.text !== "string") {
      return { ok: false, code: "invalid_input" };
    }
    const text = input.text.trim();
    return { ok: true, words: text ? text.split(/\s+/u).length : 0 };
  }
};`;

assertValid(validateManifest, manifest, "word-count manifest");
for (const tool of manifest.contributions.tools) assertValid(validateTool, tool, tool.name);
console.log(bundle(manifest, guest).archive);
