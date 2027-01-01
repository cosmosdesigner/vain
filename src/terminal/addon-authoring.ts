import { ToolError } from "../core/tool-error.js";
import { decodeArchive, fields, inspectArchiveFile, object } from "../host/addon-package.js";
import { bundle } from "../sdk/bundle.js";
import type { PortableManifest } from "../sdk/index.js";

const inputLimit = 384 * 1024;
const usage = `Usage: vain addons validate FILE.vain-addon
       vain addons pack < input.json
       vain addons template`;

async function packInput() {
  if (process.stdin.isTTY) throw new Error("Provide UTF-8 JSON on stdin: vain addons pack < input.json");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > inputLimit) throw new Error("Pack input exceeds 384 KiB.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes))) as unknown;
  } catch {
    throw new Error("Pack input must be UTF-8 JSON.");
  }
}

function starter() {
  return {
    manifest: {
      id: "hello-addon", name: "Hello add-on", version: "1.0.0", sdkVersion: 1,
      entry: "entry.js", capabilities: [],
      contributions: {
        tools: [],
        commands: [{ name: "hello", description: "Return a greeting.", inputSchema: {
          type: "object", properties: {}, additionalProperties: false,
        } }],
      },
    },
    source: 'globalThis.vainAddon = { invoke() { return { ok: true, text: "Hello from Vain." }; } };\n',
  };
}

export async function addonAuthoring(action: "validate" | "pack" | "template", operands: string[]) {
  if (operands.length !== (action === "validate" ? 1 : 0) || operands.some(value => value.startsWith("-"))) {
    throw new Error(usage);
  }
  if (action === "template") return JSON.stringify(starter(), null, 2);
  if (action === "validate") {
    try {
      const { digest, manifest } = await inspectArchiveFile(operands[0]);
      return JSON.stringify({
        valid: true, digest, sdkVersion: manifest.sdkVersion,
        tools: manifest.contributions.tools.length, commands: manifest.contributions.commands.length,
        readScopes: manifest.capabilities.length,
      }, null, 2);
    } catch (error) {
      if (error instanceof ToolError) throw authoringError(error);
      throw new Error("Could not read the selected .vain-addon archive.");
    }
  }
  const input = await packInput();
  if (!fields(input, ["manifest", "source"]) || !object(input.manifest) ||
      typeof input.manifest.entry !== "string" || Object.hasOwn(input.manifest, "entrySha256") ||
      typeof input.source !== "string") {
    throw new Error("Expected { manifest, source }: a manifest object without entrySha256 and JavaScript source as text.");
  }
  try {
    // The SDK fills in the digest; the host checks the same archive it would install.
    const { archive } = bundle(input.manifest as Omit<PortableManifest, "entrySha256">, input.source);
    decodeArchive(archive);
    return archive;
  } catch (error) {
    if (error instanceof ToolError) throw authoringError(error);
    throw new Error("Cannot pack input. Check entry name, source encoding and package size limits.");
  }
}

function authoringError(error: ToolError) {
  return new Error(error.code === "sdk_mismatch" ? "Unsupported portable SDK version; expected 1." : error.message);
}
