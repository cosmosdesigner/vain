import assert from "node:assert/strict";
import nodeModule, { registerHooks, syncBuiltinESMExports } from "node:module";
import { importInteractiveInk } from "../../build/terminal/interactive-ink.js";

const mode = process.argv[2];
const inkEntry = import.meta.resolve("ink");
const inkModule = new URL("./ink.js", inkEntry).href;
const loaded = [];
let barrelURL;
let leafURL;
const observe = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === inkModule && specifier === "es-toolkit/compat/throttle" && mode === "missing") {
      throw new Error("public subpath unavailable");
    }
    const resolved = nextResolve(specifier, context);
    if (context.parentURL === inkModule) {
      if (specifier === "es-toolkit/compat") barrelURL = resolved.url;
      if (specifier === "es-toolkit/compat/throttle") leafURL = resolved.url;
    }
    return resolved;
  },
  load(url, context, nextLoad) {
    loaded.push(url);
    if (mode === "failed" && leafURL && url === leafURL) throw new Error("fixture: throttle load failed");
    const result = nextLoad(url, context);
    if (mode === "shape" && url === inkModule) {
      const source = typeof result.source === "string" ? result.source : new TextDecoder().decode(result.source);
      return { ...result, source: source.replace("import { throttle }", "import {throttle}") };
    }
    return result;
  },
});

const originalRegister = nodeModule.registerHooks;
const originalFindPackage = nodeModule.findPackageJSON;
let installed = 0;
let removed = 0;
nodeModule.registerHooks = (options) => {
  const hook = originalRegister(options);
  installed++;
  return { deregister() { hook.deregister(); removed++; } };
};
if (mode === "unknown") {
  nodeModule.findPackageJSON = (url, ...args) => url === inkEntry ? undefined : originalFindPackage(url, ...args);
}
syncBuiltinESMExports();

try {
  if (mode === "failed") {
    await assert.rejects(importInteractiveInk(), /fixture: throttle load failed/);
    assert.ok(leafURL && loaded.includes(leafURL));
    assert.ok(barrelURL && !loaded.includes(barrelURL));
  } else {
    const ink = await importInteractiveInk();
    assert.equal(typeof ink.render, "function");
    assert.ok(barrelURL);
    if (mode === "optimized") {
      assert.ok(leafURL && loaded.includes(leafURL), "the public throttle subpath must be loaded");
      assert.ok(!loaded.includes(barrelURL), "Ink must not load the compat barrel");
      assert.equal(installed, 1);
      assert.equal(removed, 1, "the current hook must be gone before later imports");
      const [{ throttle }, { default: directThrottle }] = await Promise.all([import(barrelURL), import(leafURL)]);
      assert.equal(throttle, directThrottle, "the exports must be the same function");
      assert.ok(loaded.includes(barrelURL), "a later barrel import must still load normally");
    } else {
      assert.ok(loaded.includes(barrelURL), `${mode} must preserve Ink's original import`);
      assert.equal(leafURL, undefined);
    }
  }
  assert.equal(installed, mode === "unknown" ? 0 : 1);
  assert.equal(removed, installed);
} finally {
  nodeModule.registerHooks = originalRegister;
  nodeModule.findPackageJSON = originalFindPackage;
  syncBuiltinESMExports();
  observe.deregister();
}
