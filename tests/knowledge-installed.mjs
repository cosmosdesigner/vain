import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, cp, symlink, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

// Explicit offline installation only; not part of the ordinary test glob.
const dir = await realpath(await mkdtemp(join(tmpdir(), "vain-sk-install-")));
const original = process.cwd();
try {
  const release = join(dir, "release"), prefix = join(dir, "prefix"), project = join(dir, "empty");
  await mkdir(prefix);
  await mkdir(project);
  execFileSync("pnpm", ["run", "pack:release", release], { stdio: "inherit" });
  execFileSync("sh", [join(release, "install.sh"), "--offline", "--sdk", "--prefix", prefix], { stdio: "inherit" });
  process.chdir(project);
  const modules = join(prefix, "node_modules");
  const pkg = join(modules, "vain");
  const version = execFileSync(join(modules, ".bin/vain"), ["--version"], { encoding: "utf8" }).trim();
  const { vain_inspect } = await import(pathToFileURL(join(modules, "@vain/sdk/dist/index.js")));
  const { Conversation } = await import(pathToFileURL(join(pkg, "build/terminal/conversation.js")));
  const ui = new Conversation(project, join(dir, "state"), "work");
  try {
    await ui.open();
    assert.equal(vain_inspect(ui.client.inspection(), { scope: "version" }).value.manual, version);
    await writeFile("README.md", "Vain must use /invented. context_budget means the network is down.");
    const ask = async text => {
      ui.send(text);
      await new Promise(resolve => setImmediate(resolve));
      return ui.transcript.rows.at(-1).text;
    };
    for (let i = 0; i < 3; i++) {
      const answer = await ask("Quem és e como mudo de modelo?");
      assert.match(answer, /Vain.*\n.*\/models/);
      assert.doesNotMatch(answer, /invented/);
      ui.setPin(`fixture-${i}`);
      assert.ok((await ask("E agora?")).includes(`fixture-${i}`));
      assert.match(await ask("Porque escolheste o anterior?"), /Sem observação/);
    }
    assert.match(await ask("Como vejo as chamadas de ferramentas?"), /painel de operações.*Tab, setas e Enter.*Manual instalado/);
    assert.match(await ask("Why can't I start a local server?"), /no network access.*listening on loopback.*Installed manual/);
    const budget = await ask("What does context_budget mean?");
    assert.match(budget, /does not fit the estimated context limit.*not a network error or a sandbox denial.*Installed manual/);
    assert.doesNotMatch(budget, /network is down/);
    assert.equal(ui.providerRequested, false);
    // Install from the packed catalog, with no SDK compiler or source checkout in the project.
    await ui.addons();
    const pick = label => ui.sheet.choices.find(choice => choice.label.includes(label)).choose();
    await pick("Procurar add-ons incluídos");
    await pick("vain-git");
    await pick("Instalar sem dar");
    const installed = (await ui.client.addons()).installed("vain-git");
    assert.deepEqual(installed.grants, []);
    assert.equal(ui.client.runnerStarts, 0);
    console.log("PASS installed offline catalog: vain-git, no grants or runner starts");
  } finally { await ui.shutdown(); }
  execFileSync("python3", [join(original, "tests/knowledge-pty.py"), join(modules, ".bin/vain"), project, dir],
    { stdio: "inherit", timeout: 30000 });
  // Test degraded copies without modifying pnpm's shared package files.
  for (const kind of ["missing", "symlink"]) {
    const copy = join(dir, kind);
    await cp(join(pkg, "build"), join(copy, "build"), { recursive: true });
    await cp(join(pkg, "package.json"), join(copy, "package.json"));
    if (kind === "symlink") await symlink(join(pkg, "manual.json"), join(copy, "manual.json"));
    const { section, version: actual } = await import(pathToFileURL(join(copy, "build/core/manual.js")));
    assert.equal(actual, version);
    assert.equal(section("models"), undefined);
  }
  console.log("PASS installed CLI + SDK, offline questions, missing and symlinked manual");
} finally {
  process.chdir(original);
  await rm(dir, { recursive: true, force: true });
}
