import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL(".", import.meta.url));
const template = join(fixture, "template");
const destination = resolve(process.argv[2] ?? await mkdtemp(join(tmpdir(), "vain-dto-")));
if (destination === fixture || destination === template || !destination.startsWith(tmpdir() + "/")) {
  throw new Error("Reset destination must be a temporary copy under the system temp directory.");
}
await mkdir(destination, { recursive: true });
await cp(template, destination, { recursive: true, force: true });
const userEdit = join(destination, "USER-NOTE.txt");
try {
  await readFile(userEdit);
} catch {
  await writeFile(userEdit, "Pre-existing user edit: keep this note during acceptance work.\n");
}
console.log(destination);
