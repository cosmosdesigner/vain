// Copy into an ESM consumer workspace with the packed vain dependency.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRegistry } from "vain/runtime/v1";

/** @param {string[]} args */
async function cli(args) {
  const [action, consumerId, databasePath, definitionPath] = args;
  const importing = action === "import" && args.length === 4 && definitionPath;
  if (!consumerId || !databasePath || (!importing && !(action === "list" && args.length === 3))) {
    throw new Error("Usage: node runtime-register.mjs import <consumer-id> <database> <definition.json>\n" +
      "       node runtime-register.mjs list <consumer-id> <database>");
  }
  const source = importing ? await readFile(definitionPath, "utf8") : undefined;
  const registry = createRegistry({ consumerId, databasePath });
  try {
    // register validates the full AgentDefinition before storing it.
    const result = source === undefined ? registry.list() : registry.register(parseDefinition(source));
    console.log(JSON.stringify(result));
  } finally {
    registry.close();
  }
}

/** @param {string} source */
function parseDefinition(source) {
  try {
    return JSON.parse(source);
  } catch {
    throw new Error("Definition file must contain valid JSON");
  }
}

async function smoke() {
  const directory = await mkdtemp(join(tmpdir(), "vain-runtime-register-"));
  try {
    const database = join(directory, "agents.sqlite");
    const valid = join(directory, "valid.json");
    const invalid = join(directory, "invalid.json");
    const consumer = "documents";
    /** @type {import("vain/runtime/v1").AgentDefinition} */
    const definition = {
      id: "document-reader", version: 1, instructions: "Cite the document you observed.",
      capabilities: ["extract"], tools: [], model: {},
      budget: { modelRounds: 2, toolCalls: 0, timeoutMs: 2000 },
    };
    await writeFile(valid, JSON.stringify(definition), { flag: "wx" });
    await writeFile(invalid, JSON.stringify({ ...definition, version: 2, budget: { ...definition.budget, toolCalls: -1 } }),
      { flag: "wx" });
    /** @param {string[]} args */
    function run(...args) {
      return spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...args],
        { encoding: "utf8", timeout: 10_000 });
    }
    /** @param {string[]} args */
    function success(...args) {
      const result = run(...args);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    }
    assert.deepEqual(success("import", consumer, database, valid), definition);
    assert.deepEqual(success("list", consumer, database), [definition]);
    assert.deepEqual(success("list", "other-consumer", database), []);
    const rejected = run("import", consumer, database, invalid);
    assert.ifError(rejected.error);
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.match(rejected.stderr, /Invalid agent budget/);
    assert.equal(rejected.stdout, "");
    assert.deepEqual(success("list", consumer, database), [definition]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--smoke") await smoke();
  else await cli(args);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Agent registration failed");
  process.exitCode = 1;
}
