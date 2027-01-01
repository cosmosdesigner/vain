import assert from "node:assert/strict";
import { lstat, mkdir, readFile, readdir, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { verifyTestReport } from "./gates-evidence.mjs";

const publicExports = [".", "./bundle", "./schemas", "./testing"];
const sdkCases = [
  "compiled SDK exposes public schemas and checks tool, message, policy and event boundaries",
  "compiled authoring example emits a portable archive through public SDK exports",
  "compiled testing export runs a trusted callback with explicit synthetic service grants",
];
const fixtures = ["tests/consumer.test.ts", "examples/word-count.ts"];
const payload = /^package\/(?:package\.json|README\.md|dist\/(?:[\w.-]+\/)*[\w.-]+\.(?:js|d\.ts))$/;
const allowedMember = (name) => payload.test(name) && !name.split("/").some(part => part === "." || part === "..");

export async function verifyPackedSdk(source, pkg) {
  // npm pack emits a file-only archive. Reject linked or unexpected payloads before
  // moving them into the consumer's module search path.
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else {
        const member = `package/${relative(pkg, path).split(sep).join("/")}`;
        assert.ok(entry.isFile() && allowedMember(member), `unexpected packed SDK entry: ${member}`);
      }
    }
  }
  assert.ok((await lstat(pkg)).isDirectory() && await realpath(pkg) === pkg, "packed SDK must be a regular directory");
  await visit(pkg);
  const packed = JSON.parse(await readFile(join(pkg, "package.json"), "utf8"));
  for (const key of ["name", "version", "type", "exports", "dependencies", "optionalDependencies", "peerDependencies"]) {
    assert.deepEqual(packed[key], source[key], `packed SDK manifest mismatch: ${key}`);
  }
  assert.equal(packed.name, "@vain/sdk");
  assert.equal(packed.type, "module");
  // Provision only the SDK's runtime graph, not the entire checkout's node_modules.
  assert.deepEqual(Object.keys(packed.dependencies ?? {}), ["ajv"], "unexpected SDK production dependencies");
  for (const key of ["optionalDependencies", "peerDependencies"]) {
    assert.deepEqual(Object.keys(packed[key] ?? {}), [], `unexpected SDK ${key}`);
  }
  for (const name of publicExports) {
    for (const [condition, suffix] of [["types", ".d.ts"], ["import", ".js"]]) {
      const target = packed.exports?.[name]?.[condition];
      assert.ok(typeof target === "string" && target.startsWith("./dist/")
        && allowedMember(`package/${target.slice(2)}`) && target.endsWith(suffix),
      `invalid or missing packed SDK ${name} ${condition} target`);
      assert.ok((await lstat(join(pkg, target))).isFile(), `packed SDK ${name} ${condition} target is not a regular file`);
    }
  }
}

export async function smokePackedSdk({ source, release, consumer, run, runNode }) {
  const sourceSdk = join(source, "packages/sdk");
  const manifest = JSON.parse(await readFile(join(sourceSdk, "package.json"), "utf8"));
  assert.equal(manifest.name, "@vain/sdk");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  const archive = `vain-sdk-${manifest.version}.tgz`;
  const tarball = join(release, archive);
  const members = run("tar", ["-tzf", tarball], { log: false }).trimEnd().split("\n");
  assert.ok(members.includes("package/README.md") && members.every(allowedMember) && new Set(members).size === members.length,
    "unexpected packed SDK archive members");
  await mkdir(consumer, { mode: 0o700 });
  run("tar", ["-xzf", tarball, "-C", consumer]);
  const extracted = join(consumer, "package");
  await verifyPackedSdk(manifest, extracted);
  const modules = join(consumer, "node_modules");
  const scope = join(modules, "@vain");
  await mkdir(scope, { recursive: true, mode: 0o700 });
  await rename(extracted, join(scope, "sdk"));
  await symlink(await realpath(join(source, "node_modules", "ajv")), join(modules, "ajv"), "dir");
  await writeFile(join(consumer, "package.json"), '{"name":"vain-sdk-smoke-consumer","private":true,"type":"module"}\n', { flag: "wx" });
  for (const fixture of fixtures) {
    const target = join(consumer, fixture);
    await mkdir(dirname(target), { mode: 0o700 });
    await writeFile(target, await readFile(join(sourceSdk, fixture)), { flag: "wx" });
  }
  // Deliberately do not use the SDK tsconfig: no extends, paths or source redirects.
  runNode([
    join(source, "node_modules/typescript/bin/tsc"),
    "--strict", "--target", "ES2024", "--module", "NodeNext", "--types", "node",
    "--typeRoots", join(source, "node_modules/@types"), "--rootDir", ".", "--outDir", "compiled", ...fixtures,
  ], { cwd: consumer });
  const report = runNode(["--test", "--test-reporter=tap", "compiled/tests/consumer.test.js"], { cwd: consumer });
  const { passed } = verifyTestReport(report, { required: sdkCases, expectedSkips: [] });
  return `${archive}; external TypeScript consumer and word-count example, ${passed} tests passed with no skips`;
}
