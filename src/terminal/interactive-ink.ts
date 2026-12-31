import { readFileSync } from "node:fs";
import { findPackageJSON, registerHooks, type ResolveFnOutput } from "node:module";
import { pathToFileURL } from "node:url";

const barrelSpecifier = "es-toolkit/compat";
const throttleSpecifier = "es-toolkit/compat/throttle";
// Ink needs a named export; the public subpath exposes the same function as default.
const adapter = `data:text/javascript,${encodeURIComponent("export { default as throttle } from 'es-toolkit/compat/throttle';")}`;
const inkHeader = "import process from 'node:process';\nimport React from 'react';\nimport { throttle } from 'es-toolkit/compat';\n";
const throttleSource = "export { throttle as default } from '../dist/compat/function/throttle.mjs';";

function packageManifest(url: string, name: string, version: string): URL | undefined {
  if (!url.startsWith("file:")) return;
  const filename = findPackageJSON(url);
  if (!filename) return;
  const manifest: { name?: unknown; version?: unknown } | null = JSON.parse(readFileSync(filename, "utf8"));
  if (manifest?.name === name && manifest.version === version) return pathToFileURL(filename);
}

function knownInkModule(): string | undefined {
  try {
    const entry = import.meta.resolve("ink");
    const manifest = packageManifest(entry, "ink", "7.0.5");
    if (manifest && entry === new URL("./build/index.js", manifest).href) {
      return new URL("./build/ink.js", manifest).href;
    }
  } catch {
    // Let the normal import handle packages we cannot identify.
  }
}

export async function importInteractiveInk(): Promise<typeof import("ink")> {
  const inkModule = knownInkModule();
  if (!inkModule) return import("ink");

  let knownImport = false;
  let throttle: ResolveFnOutput | undefined;
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url === inkModule && loaded.format === "module" && loaded.source !== undefined) {
        const source = typeof loaded.source === "string" ? loaded.source : new TextDecoder().decode(loaded.source);
        knownImport = source.startsWith(inkHeader) &&
          source.indexOf(barrelSpecifier) === source.lastIndexOf(barrelSpecifier);
      }
      return loaded;
    },
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === adapter && specifier === throttleSpecifier && throttle) {
        return { ...throttle, shortCircuit: true };
      }
      const resolved = nextResolve(specifier, context);
      if (!knownImport || context.parentURL !== inkModule || specifier !== barrelSpecifier) return resolved;

      try {
        // Resolve using Ink's own package context and the original ESM conditions.
        const leaf = nextResolve(throttleSpecifier, context);
        const manifest = packageManifest(resolved.url, "es-toolkit", "1.54.0");
        if (manifest && resolved.format === "module" && leaf.format === "module" &&
            resolved.url === new URL("./dist/compat/index.mjs", manifest).href &&
            leaf.url === new URL("./compat/throttle.mjs", manifest).href &&
            readFileSync(new URL(leaf.url), "utf8").trimEnd() === throttleSource) {
          throttle = leaf;
          return { url: adapter, format: "module", shortCircuit: true };
        }
      } catch {
        // Missing or unfamiliar public subpath: keep Ink's original import.
      }
      return resolved;
    },
  });
  try {
    return await import("ink");
  } finally {
    hooks.deregister();
  }
}
