import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import assert from "node:assert/strict";

// Generate from the shipped command dispatcher and actual workspace registry.
const root = process.argv[2] ?? process.cwd();
const load = name => import(pathToFileURL(join(root, "build", name)).href);
const { Workspace } = await load("host/workspace.js");
const { version, section, topics } = await load("core/manual.js");
const source = readFileSync(join(root, "src/terminal/interface.tsx"), "utf8");
const commands = [...source.matchAll(/case "(\/[a-z-]+)":/g)].map(match => match[1]);
const help = source.match(/const help = `([^`]+)`/)?.[1] ?? "";
const tools = new Workspace(root).tools("disabled").map(({ definition }) =>
  ({ name: definition.name, capability: definition.capabilityType }));
for (const ids of [commands, tools.map(t => t.name), topics]) {
  assert.ok(ids.length);
  assert.equal(new Set(ids).size, ids.length, "Duplicate entry");
}
for (const id of commands) assert.ok(help.split(/\s+/).includes(id), `Missing help: ${id}`);
for (const id of topics) {
  const topic = section(id);
  assert.ok(topic, `Invalid manual, missing topic or version mismatch: ${id}`);
  for (const text of [topic.pt, topic.en]) {
    for (const [, ref] of text.matchAll(/(?:^|\s)(\/[a-z-]+)/g)) assert.ok(commands.includes(ref), `Unknown command: ${ref}`);
  }
}
writeFileSync(join(root, "build/product-index.json"), JSON.stringify({ version, commands, tools }));
