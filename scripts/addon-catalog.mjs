import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import git from "../addons/vain-git/manifest.mjs";
import search from "../addons/vain-search/manifest.mjs";
import testRunner from "../addons/vain-test/manifest.mjs";
import docs from "../addons/vain-docs/manifest.mjs";

// Only explicitly selected first-party manifests are imported at build time.
// Guest code is packaged as data, never executed by the builder.
const root = process.argv[2] ?? process.cwd();
const load = name => import(pathToFileURL(join(root, "build", name)).href);
const { bundle } = await load("sdk/bundle.js");
const { decodeArchive } = await load("host/addon-package.js");
const catalog = [];
for (const manifest of [git, search, testRunner, docs]) {
  const source = await readFile(new URL(`../addons/${manifest.id}/${manifest.entry}`, import.meta.url), "utf8");
  const { archive, sha256 } = bundle(manifest, source);
  const pkg = decodeArchive(archive, sha256);
  if (catalog.some(item => item.id === pkg.manifest.id)) throw new Error("Duplicate catalog ID");
  catalog.push({ id: pkg.manifest.id, archive });
}
await writeFile(join(root, "build/addon-catalog.json"), JSON.stringify(catalog));
