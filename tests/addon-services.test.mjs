import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, rm, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundle } from "../build/sdk/bundle.js";
import { openDailyApplication } from "../build/host/daily-application.js";
import { createCodingApplication } from "../build/host/coding-application.js";
import { ScriptedProvider } from "../build/providers/scripted-provider.js";
import { Conversation } from "../build/terminal/conversation.js";
import { Addons } from "../build/host/addons.js";
import { Workspace } from "../build/host/workspace.js";
import { prepareCommand } from "../build/host/workspace-command.js";
import git from "../addons/vain-git/manifest.mjs";

async function setup(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "vain-services-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "state"), { mode: 0o700 });
  await writeFile(join(dir, "state/config.json"), JSON.stringify({ models: [], profiles: { personal: {
    addonExecutables: [{ addon: git.id, executable: git.services.processes[0].executable, metadata: ".git" }],
  } } }));
  async function open(name, profile = "personal") {
    const root = join(dir, name);
    await mkdir(root);
    const { client } = await openDailyApplication(root, join(dir, "state"), profile);
    t.after(() => client.close());
    return client.addons();
  }
  const host = await open("repo");
  async function pack(manifest, source) {
    const file = join(dir, `${manifest.id}.vain-addon`);
    const { archive } = bundle(manifest, source);
    await writeFile(file, archive);
    return file;
  }
  return { host, pack, open, root: join(dir, "repo") };
}
const command = { name: "query", description: "Fixture", inputSchema: { type: "object", properties: {}, additionalProperties: false } };
const base = { id: "fixture", name: "Fixture", version: "1.0.0", sdkVersion: 1, capabilities: [],
  entry: "fixture.js", contributions: { tools: [], commands: [command] } };
const guest = body => `globalThis.vainAddon = {invoke(name, input, host) { ${body} }}`;

test("offline catalog installs via TUI review without compilation or automatic grants", async t => {
  const { root, host } = await setup(t);
  const ui = new Conversation(root, join(root, "../state"), "personal");
  t.after(() => ui.shutdown());
  const pick = label => ui.sheet.choices.find(c => c.label.includes(label)).choose();
  await ui.addons();
  await pick("Procurar add-ons incluídos");
  await pick("vain-git");
  assert.deepEqual(host.list(), []);
  await assert.rejects(host.review("install", "vain-git", { catalog: true, digest: "0".repeat(64) }),
    { code: "catalog_changed" });
  await pick("Instalar sem dar");
  assert.deepEqual(host.installed("vain-git").grants, []);
  assert.equal(host.tools().length, 5);
  assert.equal(ui.client.runnerStarts, 0);
  if (process.platform !== "darwin") return;
  assert.match(ui.sheet.detail(), /Consultas limitadas/);
  await ui.addons();
  await pick("vain-git");
  await pick("Ativar todas as");
  assert.equal(host.queryAccess(git.id), "enabled");
});

test("generic search and storage grants are separate, scoped and revocable", async t => {
  const { host, root, open, pack } = await setup(t);
  const other = await open("other");
  for (const folder of [root, join(root, "../other")]) {
    await mkdir(join(folder, "notes"));
    await writeFile(join(folder, "notes/file"), "needle");
  }
  const file = await pack({ ...base, services: { search: ["notes"], storage: true } }, guest(`
    const matches = host.search("notes", "needle");
    const previous = host.storage.get("last");
    host.storage.set("last", "saved");
    return {ok: true, previous, count: matches.entries.length};
  `));
  const install = async () => (await host.review("install", file)).apply("allow");
  await install();
  const run = h => h.command("fixture", "query", {});
  assert.deepEqual(await run(host), { ok: true, previous: null, count: 1 });
  assert.equal((await run(host)).previous, "saved");
  assert.equal((await run(other)).previous, null);
  const scoped = path => new Addons(join(root, "../state"), "personal", root, {
    capabilities: [{ type: "search", pathPattern: join(root, path) }],
  });
  assert.equal((await run(scoped("notes"))).count, 1);
  await assert.rejects(run(scoped("other")), { code: "capability_denied" });
  for (const scope of ["storage:local", "search:notes"]) {
    host.grant("fixture", scope, false);
    await assert.rejects(run(host), { code: "capability_denied" });
    host.grant("fixture", scope, true);
  }
  host.remove("fixture");
  await install();
  assert.equal((await run(host)).previous, null);
});

test("service validation rejects arbitrary executable paths and undeclared operations", async t => {
  const { host, pack } = await setup(t);
  for (const op of [{ contribution: "query", executable: "./tool", args: [] },
    { contribution: "absent", executable: "/bin/echo", args: [] },
    { contribution: "query", executable: "/bin/echo", args: [], metadata: "../outside" },
    { contribution: "query", executable: "/bin/echo", args: [], requires: "unrestricted" }]) {
    const file = await pack({ ...base, services: { processes: [op] } }, guest("return host.process()"));
    await assert.rejects(host.review("install", file), { code: "invalid_package" });
  }
  const file = await pack(base, guest("return host.process()"));
  (await host.review("install", file)).apply("deny");
  await assert.rejects(host.command("fixture", "query", {}), { code: "capability_denied" });
});

for (const kind of ["work", "personal"]) test(`bundled queries without prompts: ${kind}`,
  { skip: process.platform !== "darwin" }, async t => {
    const { root: repo, pack } = await setup(t);
    const state = join(repo, "../state");
    await writeFile(join(state, "config.json"), JSON.stringify({ models: [] }));
    const root = kind === "work" ? join(repo, "../other") : repo;
    if (kind === "work") await mkdir(root);
    execFileSync(git.services.processes[0].executable, ["init", "-q", "-b", "fixture"], {
      cwd: root, env: { HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
    });
    const ui = new Conversation(root, state, kind);
    t.after(() => ui.shutdown());
    await ui.addons();
    await ui.sheet.choices[0].choose();
    await ui.sheet.choices.find(c => c.label.includes(git.id)).choose();
    assert.match(ui.sheet.choices[0].label, /Instalar e ativar/);
    await ui.sheet.choices[0].choose();
    const host = await ui.client.addons();
    assert.equal(host.queryAccess(git.id), "enabled");
    assert.equal((await host.command(git.id, "branches", {})).ok, true);
    const provider = new ScriptedProvider([
      [{ type: "tool-call", name: "git_branches", argumentsRaw: "{}" }, { type: "complete" }],
      [{ type: "delta", content: "done" }, { type: "complete" }],
    ]);
    const app = await createCodingApplication({ workspace: root, provider, addons: host, profile: { kind } });
    t.after(() => app.close());
    let prompts = 0;
    await app.runTurn({ instruction: "Quais os branches que tenho?", sessionId: "fixture", model: "fixture",
      approve: () => { prompts++; return "deny"; } });
    assert.equal(prompts, 0);
    assert.equal(host.runnerStarts, 2);
    const denied = new Addons(state, kind, root, { capabilities: [] }, "restricted");
    await assert.rejects(denied.command(git.id, "branches", {}), { code: "capability_denied" });
    const source = await readFile(new URL("../addons/vain-git/entry.js", import.meta.url), "utf8");
    const changed = await pack({ ...git, name: "Modified Git", version: "2.0.0" }, source);
    assert.equal((await host.review("update", changed)).automaticQueries, false);
    for (const [mode, rules] of [["disabled", undefined], ["personal", []]]) {
      const blocked = new Addons(state, kind, root, undefined, mode, rules);
      await assert.rejects(blocked.command(git.id, "branches", {}), { code: "capability_denied" });
    }
    const { digest } = host.installed(git.id);
    host.grant(git.id, `process:branches:${digest}`, false);
    await assert.rejects(host.command(git.id, "branches", {}), { code: "capability_denied" });
    assert.equal(host.queryAccess(git.id), "limited");
  });

test("standalone Git add-on: grant, approval, profile and revision checks", async t => {
  const { host, root, open, pack } = await setup(t);
  const work = await open("other", "work");
  const source = await readFile(new URL("../addons/vain-git/entry.js", import.meta.url), "utf8");
  const file = await pack(git, source + "\n// external variant");
  const install = async h => (await h.review("install", file)).apply("allow");
  await install(work);
  await assert.rejects(work.command(git.id, "status", {}, undefined, async () => true), { code: "capability_denied" });
  const item = await install(host);
  assert.equal(host.tools().length, 5);
  await assert.rejects(host.command(git.id, "status", {}), { code: "denied" });
  const scope = item.grants.find(s => s.startsWith("process:status:"));
  await assert.rejects(host.command(git.id, "status", {}, undefined, async target => {
    assert.equal(target.cwd, root);
    assert.equal(target.metadata, ".git");
    assert.ok(target.args.includes("status"));
    host.grant(git.id, scope, false);
    return true;
  }), { code: "addon_changed" });
  assert.equal(host.runnerStarts, 0);
  host.grant(git.id, scope, true);
  if (process.platform === "darwin") {
    const executable = git.services.processes[0].executable;
    // Only the disposable fixture builder writes history, never the guest.
    const seed = (...args) => execFileSync(executable, args, { cwd: root, env: { HOME: root, GIT_CONFIG_NOSYSTEM: "1" } });
    seed("init", "-q", "-b", "fixture");
    const file = join(root, "visible.txt");
    await writeFile(file, "initial\n");
    seed("add", "visible.txt");
    seed("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Synthetic baseline");
    await writeFile(file, "prepared\n");
    seed("add", "visible.txt");
    await writeFile(file, "modified\n");
    await mkdir(join(root, "nested"));
    await mkdir(join(root, "nested/.env.d"));
    for (const path of ["nested/.ENV.local", ".config", "nested/.env.d/token"]) {
      await writeFile(join(root, path), "synthetic-private-marker");
      seed("add", "-f", path);
      await writeFile(join(root, path), "working-private-marker");
    }
    const index = await readFile(join(root, ".git/index"));
    let approvals = 0;
    for (const [name, expected] of Object.entries({ status: /visible.txt/, log: /Synthetic baseline/, branches: /\* fixture/,
      diff: /\+modified/, staged: /\+prepared/ })) {
      const result = await host.command(git.id, name, {}, undefined, async () => { approvals++; return true; });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.match(result.text, expected);
      assert.doesNotMatch(JSON.stringify(result), /private-marker|\.env\.local|\.config|\.env\.d/i);
    }
    assert.equal(approvals, 5);
    assert.equal(host.runnerStarts, 5);
    assert.deepEqual(await readFile(join(root, ".git/index")), index);
    assert.equal(await readFile(file, "utf8"), "modified\n");
    const ui = new Conversation(root, join(root, "../state"), "personal");
    t.after(() => ui.shutdown());
    await ui.addons("vain-git.status");
    const invocation = ui.sheet.prompt("{}");
    assert.match(ui.decision.detail, /--no-optional-locks/);
    ui.decision.yes();
    await invocation;
    assert.match(ui.sheet.detail(), /visible.txt/);
    await ui.addons("vain-git.status");
    const denied = ui.sheet.prompt("{}");
    ui.decision.no();
    await denied;
    assert.equal(ui.client.runnerStarts, 1);
  }
  const provider = new ScriptedProvider([
    [{ type: "tool-call", name: "git_status", argumentsRaw: "{}" }, { type: "complete" }],
    [{ type: "delta", content: "done" }, { type: "complete" }],
  ]);
  const app = await createCodingApplication({ workspace: root, provider, addons: host, profile: { kind: "personal" } });
  t.after(() => app.close());
  const approvals = [];
  const before = host.runnerStarts;
  await app.runTurn({ instruction: "status", sessionId: "fixture", model: "fixture",
    approve: request => { approvals.push(request); return "deny"; } });
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].capabilityType, "run");
  assert.equal(approvals[0].target.digest, item.digest);
  assert.equal(host.runnerStarts, before);
  host.enable(git.id, false);
  assert.deepEqual(host.tools(), []);
});

test("dedicated process sandbox denies writes, outside reads, exec, forks and network; limits output and cancellation",
  { skip: process.platform !== "darwin" }, async t => {
    const { root } = await setup(t);
    const workspace = new Workspace(root);
    await writeFile(join(root, "inside"), "fixture");
    await writeFile(join(root, "../outside"), "fixture");
    await writeFile(join(root, ".env"), "synthetic");
    const server = createServer(socket => socket.destroy());
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    // Test the policy directly, not the public broker. This interpreter is
    // never registered in a profile or exposed to the guest.
    const run = (script, signal = AbortSignal.timeout(3000)) =>
      prepareCommand(workspace, "restricted", { command: "/usr/bin/perl", args: ["-e", script] }, {})
        .execute(signal, () => {});
    const probe = await run(`
      open(my $f, "<", "inside") or die "missing workspace";
      die "outside" if open(my $o, "<", "../outside");
      die "sensitive" if open(my $s, "<", ".env");
      die "write" if open(my $w, ">", "unexpected");
      die "fork" if defined fork();
      if (socket(my $sock, 2, 1, 0)) {
        my $addr = pack("CCnC4x8", 16, 2, ${server.address().port}, 127, 0, 0, 1);
        connect($sock, $addr) and die "network";
      }
      die "expected sandbox denial" unless (0 + $!) == 1 || (0 + $!) == 13;
      exec "/bin/sh", "-c", "exit 12";
      print "restricted";
    `);
    assert.equal(probe.stdout, "restricted", JSON.stringify(probe));
    const large = await run('print "x" x 9000;');
    assert.equal(large.stdout.length, 8192);
    assert.equal(large.truncated.stdout, true);
    const cancelled = await run("sleep 10;", AbortSignal.timeout(150));
    assert.equal(cancelled.code, "cancelled");
  });

test("generic process requires an external operator rule in addition to the package grant", async t => {
  const { host, pack } = await setup(t);
  const manifest = { ...base, services: { processes: [{ contribution: "query", executable: "/bin/echo", args: ["fixture"] }] } };
  const file = await pack(manifest, guest("return host.process()"));
  (await host.review("install", file, { trusted: true })).apply("allow");
  await assert.rejects(host.command(base.id, "query", {}, undefined, async () => true), { code: "capability_denied" });
  assert.equal(host.runnerStarts, 0);
});
