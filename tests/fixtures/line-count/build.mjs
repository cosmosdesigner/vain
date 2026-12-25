// Standalone fixture builder: imports no Vain CLI/host modules.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const definition = {
  description: "Count lines in a workspace text file.",
  inputSchema: { type: "object", properties: { path: { type: "string", minLength: 1, maxLength: 1024 } },
    required: ["path"], additionalProperties: false },
};
export async function build(path, overrides = {}, code) {
  const source = code ?? await readFile(new URL("line-count.js", import.meta.url), "utf8");
  const manifest = {
    id: "line-count", name: "Line Count", version: "1.0.0", sdkVersion: 1, entry: "line-count.js",
    capabilities: [{ type: "read", pathPattern: "notes" }],
    contributions: { tools: [{ name: "line_count", ...definition }], commands: [{ name: "count_lines", ...definition }] },
    entrySha256: hash(source), ...overrides,
  };
  const raw = JSON.stringify(manifest);
  const digest = hash(JSON.stringify([raw, manifest.entry, source]));
  await writeFile(path, JSON.stringify({
    format: 1, sha256: digest, files: { "manifest.json": raw, [manifest.entry]: source },
  }));
  return digest;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (!process.argv[2]) throw new Error("Usage: node build.mjs OUTPUT.vain-addon");
  console.log(await build(process.argv[2]));
}
