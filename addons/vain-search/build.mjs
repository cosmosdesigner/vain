import { readFile, writeFile } from "node:fs/promises";
import { bundle } from "@vain/sdk/bundle";
import manifest from "./manifest.mjs";

const source = await readFile(new URL("entry.js", import.meta.url), "utf8");
const { archive, sha256 } = bundle(manifest, source);
await writeFile(process.argv[2] ?? "vain-search.vain-addon", archive, { flag: "wx" });
console.log(sha256);
