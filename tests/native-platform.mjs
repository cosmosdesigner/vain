import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const build = process.env.VAIN_TEST_BUILD ? pathToFileURL(process.env.VAIN_TEST_BUILD + "/") : new URL("../build/", import.meta.url);
const load = path => import(new URL(path, build));
const { Workspace } = await load("host/workspace.js");
const { prepareCommand } = await load("host/workspace-command.js");
const { doctor } = await load("host/doctor.js");
const { openDailyConfig } = await load("host/daily-config.js");
const { Addons } = await load("host/addons.js");
const { bundle } = await load("sdk/bundle.js");
const { SqliteSessionStore } = await load("host/sqlite-session-store.js");
const { createPrivateFileSync, ownerControlled } = await load("host/private-state.js");
const { windowsRunnerFailure } = await load("host/workspace-command-windows.js");

test("Windows restricted diagnostics only accept exact trusted stages and bounded numeric codes", () => {
  assert.equal(windowsRunnerFailure("failure:probe-create-process:203\n"),
    "Windows restricted runner stage: probe-create-process (Win32 203).");
  assert.equal(windowsRunnerFailure("failure:launcher-local-appdata:3\n"),
    "Windows restricted runner stage: launcher-local-appdata (Win32 3).");
  assert.equal(windowsRunnerFailure("ready\nfailure:job-drain:0\n"), "Windows restricted runner stage: job-drain.");
  for (const info of ["", "ready\nexit:5\n", "failure:guest-output:5\n", "failure:token-lpac:4294967296\n",
    "failure:directory-acl:C:\\private\\path\n", "failure:token-lpac:5\n\n",
    "failure:token-lpac:5\nother data", "ready\nready\nfailure:token-lpac:5\n"]) {
    assert.equal(windowsRunnerFailure(info), undefined);
  }
  assert.equal(
    windowsRunnerFailure("failure:probe-runtime-exit:2147483651\nprobe-output:466174616c206572726f72\n"),
    "Windows restricted runner stage: probe-runtime-exit (Win32 2147483651). Guest output: Fatal error");
  for (const invalid of ["failure:token-lpac:5\nprobe-output:zz\n", "failure:token-lpac:5\nprobe-output:0\n"]) {
    assert.equal(windowsRunnerFailure(invalid), undefined);
  }
});

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-native-")));
  const repo = join(root, "projeto Ω"), state = join(root, "private state");
  await mkdir(repo);
  t.after(() => rm(root, { force: true, recursive: true }));
  return { root, repo, state, workspace: new Workspace(repo) };
}

async function requireRestrictedSandbox(t, workspace) {
  const probe = await prepareCommand(workspace, "restricted", {
    command: "node",
    args: ["--version"],
  }).execute(AbortSignal.timeout(10000), () => {});
  if (probe.code === "sandbox_unavailable") {
    t.skip(probe.message ?? "Restricted sandbox unavailable");
    return false;
  }
  return true;
}

test("compiled workspace retains UTF-8 BOM, Unicode and CRLF, and denies portable traversal", async t => {
  const { repo, workspace } = await fixture(t);
  const path = "café.txt";
  await writeFile(join(repo, path), "\ufeffolá\r\nfim\r\n");
  const patch = workspace.tools("disabled").find(tool => tool.definition.name === "patch").prepare({
    path, expectedHash: workspace.read(path).hash, oldText: "olá\n", newText: "Olá 🌍\n",
  });
  patch.plan();
  assert.equal((await patch.execute(new AbortController().signal, () => {})).verified, true);
  assert.equal(await readFile(join(repo, path), "utf8"), "\ufeffOlá 🌍\r\nfim\r\n");
  for (const invalid of ["../outside", "C:\\outside", "\\\\server\\share", ".git/config", ".ENV.local"]) {
    assert.throws(() => workspace.locate(invalid));
  }
  if (process.platform === "win32") {
    for (const invalid of ["café.txt:secret", "café.txt.", "NUL.txt", "COM¹"]) assert.throws(() => workspace.locate(invalid));
  }
});

test("private state, SQLite reopen, and QuickJS capability queries preserve grants", async t => {
  const { root, repo, state } = await fixture(t);
  const config = await openDailyConfig(state, repo);
  await config.bind("personal");
  await config.saveChatGPTSettings("personal", {});
  const reopened = await openDailyConfig(state, repo, { readOnly: true });
  assert.equal(reopened.binding, "personal");
  assert.equal(reopened.configPresent, true);
  new SqliteSessionStore(config.database, { workspace: repo, profile: "personal" }).close();
  new SqliteSessionStore(config.database, { workspace: repo, profile: "personal" }).close();
  await writeFile(join(repo, "allowed.txt"), "allowed");
  await writeFile(join(repo, "denied.txt"), "denied");
  const addon = join(root, "query.vain-addon");
  await writeFile(addon, bundle({ id: "portable-query", name: "Query", version: "1.0.0", sdkVersion: 1,
    entry: "query.js", capabilities: [{ type: "read", pathPattern: "allowed.txt" }],
    contributions: { tools: [], commands: [{ name: "query", description: "Query",
      inputSchema: { type: "object", properties: {}, additionalProperties: false } }] },
  }, `globalThis.vainAddon = {invoke(name, input, host) {
    return {ok: true, allowed: host.capability({type:"read",path:"allowed.txt"}),
      denied: host.capability({type:"read",path:"denied.txt"}), process: host.capability({type:"process"})};
  }};`).archive);
  const addons = new Addons(state, "personal", repo);
  (await addons.review("install", addon)).apply("allow");
  assert.deepEqual(await addons.command("portable-query", "query", {}), { ok: true, allowed: true, denied: false, process: false });
  addons.grant("portable-query", "allowed.txt", false);
  assert.equal((await addons.command("portable-query", "query", {})).allowed, false);
});

test("native restricted capability is checked, never inferred from an executable path", async t => {
  const { repo, state, workspace } = await fixture(t);
  if (!await requireRestrictedSandbox(t, workspace)) return;
  const report = await doctor(repo, state, "work");
  if (process.platform === "win32") {
    const result = await prepareCommand(workspace, "restricted", { command: "cmd.exe", args: [] })
      .execute(AbortSignal.timeout(3000), () => {});
    assert.equal(result.code, "command_unavailable");
    assert.equal(result.exitCode, null);
  }
  const { restrictedExecution } = report.capabilities;
  assert.equal(report.commands.restrictedStatus, "probe-passed", restrictedExecution.evidence);
  assert.equal(restrictedExecution.status, "available");
  if (process.platform === "linux" || process.platform === "win32") {
    assert.match(restrictedExecution.evidence, /current Node runtime with --version/);
  }
});

if (process.platform === "linux") {
  test("bwrap runs the mounted Node version probe and doctor rejects a version mismatch", async t => {
    const { root, repo, state, workspace } = await fixture(t);
    const result = await prepareCommand(workspace, "restricted", { command: "/vain-runtime/node", args: ["--version"] })
      .execute(AbortSignal.timeout(8000), () => {});
    assert.equal(result.ok, true, `Restricted version probe: ${result.code ?? "unknown failure"}`);
    assert.equal(result.stdout.trim(), process.version);

    // Keep the real sandbox and runtime; change only the expected version for the negative check.
    const version = Object.getOwnPropertyDescriptor(process, "version");
    Object.defineProperty(process, "version", { value: `${process.version}-different` });
    try {
      const report = await doctor(repo, state, "work");
      assert.equal(report.commands.restrictedStatus, "unavailable");
      assert.deepEqual(report.capabilities.restrictedExecution, {
        status: "unavailable",
        evidence: "The restricted Node version did not match the host runtime. There was no unrestricted fallback.",
      });
      assert.ok(!JSON.stringify(report).includes(root));
    } finally { Object.defineProperty(process, "version", version); }
  });

  test("bwrap runs from a filtered, read-only snapshot with isolated network and PID namespace", async t => {
    const { root, repo, workspace } = await fixture(t);
    const outer = join(root, "outside.txt");
    await writeFile(outer, "outside");
    await writeFile(join(repo, "public.txt"), "public");
    await writeFile(join(repo, ".ENV.local"), "secret");
    await symlink(outer, join(repo, "symbolic"));
    await link(outer, join(repo, "hard"));
    execFileSync("mkfifo", [join(repo, "pipe")]);
    const server = createServer(socket => socket.end());
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const port = server.address().port;
    const hostSocket = createConnection({ port, host: "127.0.0.1" });
    try { await once(hostSocket, "connect"); }
    finally { hostSocket.destroy(); }
    await writeFile(join(repo, "check.mjs"), `
      import assert from "node:assert/strict";
      import { readdirSync, readFileSync, writeFileSync } from "node:fs";
      import { createConnection } from "node:net";
      import { networkInterfaces } from "node:os";
      assert.equal(process.cwd(), "/workspace");
      assert.equal(readFileSync("public.txt", "utf8"), "public");
      for (const name of [".ENV.local", "symbolic", "hard", "pipe"]) assert(!readdirSync(".").includes(name));
      for (const path of process.argv.slice(2, 4)) assert.throws(() => readFileSync(path));
      assert.throws(() => writeFileSync("public.txt", "modified"));
      assert.throws(() => writeFileSync("new.txt", "created"));
      assert.deepEqual(Object.keys(networkInterfaces()), ["lo"]);
      const status = readFileSync("/proc/self/status", "utf8");
      for (const field of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
        assert.match(status, new RegExp("^" + field + ":\\\\s+0+$", "m"));
      }
      const limits = readFileSync("/proc/self/limits", "utf8");
      for (const [label, soft, hard] of [
        ["Max address space", 17179869184, 17179869184], ["Max cpu time", 30, 31],
        ["Max open files", 256, 256], ["Max file size", 16777216, 16777216], ["Max core file size", 0, 0],
      ]) {
        const row = limits.split("\\n").find(line => line.startsWith(label));
        assert.deepEqual(row?.slice(label.length).trim().split(/\\s+/).slice(0, 2), [String(soft), String(hard)]);
      }
      const socket = createConnection({ port: +process.argv[4], host: "127.0.0.1" });
      await new Promise((resolve, reject) => socket.once("error", resolve).once("connect", () => {
        socket.destroy(); reject(new Error("host network reachable"));
      }));
      if (+process.argv[5] > 4) assert.throws(() => readFileSync("/proc/" + process.argv[5] + "/cmdline"));
      console.log("isolated");
    `);
    const result = await prepareCommand(workspace, "restricted", { command: "node",
      args: ["check.mjs", outer, join(repo, "public.txt"), String(port), String(process.pid)] })
      .execute(AbortSignal.timeout(8000), () => {});
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(result.stdout, /isolated/);
    assert.equal(await readFile(join(repo, "public.txt"), "utf8"), "public");
  });

  test("bwrap cancellation stops detached, stubborn descendants with inherited pipes", async t => {
    const { repo, workspace } = await fixture(t);
    await writeFile(join(repo, "child.mjs"), `
      import { spawn } from "node:child_process";
      spawn(process.execPath, ["-e", 'process.on("SIGTERM",()=>{}); console.log("detached-ready"); setInterval(()=>{},100)'],
        { detached: true, stdio: "inherit" }).unref();
      process.on("SIGTERM", ()=>{});
      setInterval(()=>{},100);
    `);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]);
    const started = Date.now();
    let output = "";
    const result = await prepareCommand(workspace, "restricted", { command: "node", args: ["child.mjs"] })
      .execute(signal, (_channel, chunk) => {
        output += chunk;
        if (output.includes("detached-ready")) controller.abort();
      });
    assert(controller.signal.aborted, JSON.stringify(result));
    assert.equal(result.code, "cancelled");
    assert(Date.now() - started < 5500);
  });
}

if (process.platform === "win32") {
  test("native private state creates checked nested directories and leaves existing paths untouched", async t => {
    const { root, state } = await fixture(t);
    const { createWindowsPrivateDirectory } = await load("host/private-state.js");
    const { windowsRunner } = await load("host/native-platform.js");
    const parent = join(state, "nested Ω"), leaf = join(parent, "state");
    createWindowsPrivateDirectory(leaf);
    for (const path of [state, parent, leaf]) assert.equal(ownerControlled(path, await lstat(path), 0o077), true);
    const marker = join(leaf, "keep.txt");
    await writeFile(marker, "keep");
    createWindowsPrivateDirectory(leaf);
    assert.equal(await readFile(marker, "utf8"), "keep");
    assert.throws(() => createWindowsPrivateDirectory(marker), /requires a private owner-only Windows ACL/);
    const alias = join(root, "alias");
    await symlink(leaf, alias, "junction");
    assert.throws(() => createWindowsPrivateDirectory(join(alias, "new")), /requires a private owner-only Windows ACL/);
    await assert.rejects(() => lstat(join(leaf, "new")), { code: "ENOENT" });

    const retry = spawnSync(windowsRunner, ["--stage-parent", leaf], {
      cwd: root, env: { SystemRoot: process.env.SystemRoot }, encoding: "utf8", windowsHide: true, timeout: 5000,
    });
    assert.equal(retry.error?.code, undefined);
    assert.equal(retry.status, 2);
    assert.equal(windowsRunnerFailure(retry.stdout), "Windows restricted runner stage: directory-create (Win32 183).");
    assert.equal(retry.stderr, "");
  });

  test("Windows exclusive private-file creation verifies the owner and does not repair unsafe existing entries", async t => {
    const { state, repo } = await fixture(t);
    const config = await openDailyConfig(state, repo);
    await config.bind("personal");
    await config.saveChatGPTSettings("personal", {});
    await config.saveChatGPTSettings("personal", {});
    new SqliteSessionStore(config.database, { workspace: repo, profile: "personal" }).close();
    assert.equal(ownerControlled(config.file, await lstat(config.file), 0o022), true);
    assert.equal(ownerControlled(config.database, await lstat(config.database), 0o077), true);
    const content = await readFile(config.file);
    assert.throws(() => createPrivateFileSync(config.file), { code: "EEXIST" });
    const alias = join(state, "existing-config-link");
    await link(config.file, alias);
    await assert.rejects(() => openDailyConfig(state, repo, { readOnly: true }), /Untrusted Vain configuration file/);
    await assert.rejects(() => openDailyConfig(state, repo), /Untrusted Vain configuration file/);
    assert.throws(() => createPrivateFileSync(alias), { code: "EEXIST" });
    assert.equal((await lstat(alias)).nlink, 2);
    assert.deepEqual(await readFile(alias), content);
    await link(config.database, join(state, "existing-sqlite-link"));
    assert.throws(() => new SqliteSessionStore(config.database, { workspace: repo, profile: "personal" }),
      /Session database must be a private regular file/);
  });

  test("LPAC setup reports bounded snapshot rejection without running the requested command", async t => {
    const { repo, workspace } = await fixture(t);
    if (!await requireRestrictedSandbox(t, workspace)) return;
    const file = join(repo, "oversize-fixture.bin");
    await writeFile(file, "");
    await truncate(file, 16 * 1024 * 1024 + 1);
    const result = await prepareCommand(workspace, "restricted", { command: "node",
      args: ["-e", "console.log('must-not-run')"] }).execute(AbortSignal.timeout(15000), () => {});
    assert.equal(result.code, "sandbox_unavailable", result.message);
    assert.match(result.message ?? "", /Windows restricted runner stage: snapshot-limit\.$/);
    assert.equal(result.exitCode, null);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  });

  test("LPAC executes Node from a read-only snapshot and denies originals, secrets, and host loopback", async t => {
    const { root, repo, workspace } = await fixture(t);
    if (!await requireRestrictedSandbox(t, workspace)) return;
    const sentinel = "VAIN_TEST_HOST_ENV_ONLY";
    const previous = process.env[sentinel];
    process.env[sentinel] = "synthetic-only";
    t.after(() => { if (previous === undefined) delete process.env[sentinel]; else process.env[sentinel] = previous; });
    const outside = join(root, "outside.txt");
    await writeFile(outside, "outside");
    await writeFile(join(repo, "allowed.txt"), "allowed");
    await writeFile(join(repo, ".vain-check-denial"), "ordinary repository file");
    await writeFile(join(repo, ".ENV.fixture"), "synthetic");
    await link(outside, join(repo, "hard.txt"));
    await symlink(root, join(repo, "junction"), "junction");
    const server = createServer(socket => socket.end());
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const command = "node";
    await writeFile(join(repo, "check.mjs"), `
      import assert from "node:assert/strict";
      import { readdirSync, readFileSync, writeFileSync } from "node:fs";
      import { createConnection } from "node:net";
      import { dirname, join } from "node:path";
      const stagedGuest = join(dirname(dirname(process.execPath)), "guest");
      for (const key of ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"]) {
        assert(process.env[key]?.toLowerCase() === stagedGuest.toLowerCase(), "host profile or temp was visible");
      }
      assert(process.env.VAIN_TEST_HOST_ENV_ONLY === undefined, "host environment was inherited");
      assert.equal(readFileSync("allowed.txt","utf8"), "allowed");
      for (const name of [".ENV.fixture","hard.txt","junction"]) assert(!readdirSync(".").includes(name));
      const denied = error => ["EACCES", "EPERM"].includes(error.code);
      for (const path of process.argv.slice(2, 4)) assert.throws(() => readFileSync(path), denied);
      assert.equal(readFileSync(".vain-check-denial", "utf8"), "ordinary repository file");
      assert.throws(() => writeFileSync("allowed.txt","modified"), denied);
      assert.throws(() => writeFileSync("new.txt","created"), denied);
      const socket = createConnection({ port:+process.argv[4], host:"127.0.0.1" });
      const failure = await new Promise((resolve,reject) => socket.once("error",resolve).once("connect",() => {
        socket.destroy(); reject(new Error("host network reachable"));
      }));
      assert(denied(failure), String(failure));
      console.log("isolated");
    `);
    const result = await prepareCommand(workspace, "restricted", { command,
      args: ["check.mjs", outside, join(repo, "allowed.txt"), String(server.address().port)] })
      .execute(AbortSignal.timeout(15000), () => {});
    assert.equal(result.ok, true, result.message ?? result.code);
    assert.match(result.stdout, /isolated/);
    assert.equal(await readFile(join(repo, "allowed.txt"), "utf8"), "allowed");
  });

  test("restricted Windows Job caps active processes while allowing children within the limit", async t => {
    const { workspace } = await fixture(t);
    if (!await requireRestrictedSandbox(t, workspace)) return;
    const result = await prepareCommand(workspace, "restricted", { command: "node", args: ["-e", `
      const assert = require("node:assert/strict");
      const { spawn } = require("node:child_process");
      const children = [];
      const states = Array.from({ length: 16 }, () => new Promise(resolve => {
        const child = spawn(process.execPath, ["-e", "console.log('child-ready');setInterval(()=>{},1000)"],
          { stdio: ["ignore", "pipe", "ignore"] });
        children.push(child);
        child.once("error", () => resolve(false));
        child.once("exit", () => resolve(false));
        let output = "";
        child.stdout?.on("data", chunk => {
          output += chunk;
          if (output.includes("child-ready")) resolve(true);
        });
      }));
      Promise.all(states).then(results => {
        for (const child of children) child.kill();
        assert.equal(results.filter(Boolean).length, 15);
        console.log("job-limit-enforced");
      });
    `] }).execute(AbortSignal.timeout(25000), () => {});
    assert.equal(result.ok, true, result.message ?? result.code);
    assert.match(result.stdout, /job-limit-enforced/);
  });

  test("restricted Windows Job rejects excessive committed memory", async t => {
    const { workspace } = await fixture(t);
    if (!await requireRestrictedSandbox(t, workspace)) return;
    const result = await prepareCommand(workspace, "restricted", { command: "node", args: ["-e", `
      const buffers = [];
      for (let i = 0; i < 36; i++) {
        buffers.push(Buffer.alloc(16 * 1024 * 1024, 1));
        if (i === 3) console.log("64-MiB-committed");
      }
      console.log("576-MiB-committed", buffers.length);
    `] }).execute(AbortSignal.timeout(25000), () => {});
    assert.equal(result.code, "nonzero_exit", result.message ?? result.code);
    assert.match(result.stdout, /64-MiB-committed/);
    assert.doesNotMatch(result.stdout, /576-MiB-committed/);
  });

  test("Windows Job Object preserves exact argv and exit status under personal approval", async t => {
    const { workspace } = await fixture(t);
    const args = ["a b", 'x"y', "c:\\backslash\\", "", "café 🌍", "& | %"];
    const result = await prepareCommand(workspace, "personal", {
      command: "node", args: ["-e", "console.log(JSON.stringify(process.argv.slice(1)));process.exit(37)", "--", ...args],
    }).execute(AbortSignal.timeout(10000), () => {});
    assert.equal(result.code, "nonzero_exit", JSON.stringify(result));
    assert.equal(result.exitCode, 37);
    assert.deepEqual(JSON.parse(result.stdout), args);
  });

  for (const parentDeath of [false, true]) {
    test(`Windows Job terminates detached descendants after ${parentDeath ? "host death" : "cancellation"}`, async t => {
      const { repo, workspace } = await fixture(t);
      const marker = join(repo, "ticks.txt");
      const childScript = `require("node:fs").appendFileSync("ticks.txt","x");console.log("descendant-ready");` +
        `setInterval(()=>require("node:fs").appendFileSync("ticks.txt","x"),50)`;
      await writeFile(join(repo, "tree.cjs"), `require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(childScript)}],
        {detached:true,stdio:"inherit"}).unref();setInterval(()=>{},100)`);
      if (parentDeath) {
        const commandURL = new URL("host/workspace-command.js", build).href;
        const workspaceURL = new URL("host/workspace.js", build).href;
        const harness = spawn(process.execPath, ["--input-type=module", "-e", `
          import {prepareCommand} from ${JSON.stringify(commandURL)};
          import {Workspace} from ${JSON.stringify(workspaceURL)};
          await prepareCommand(new Workspace(process.cwd()),"personal",{command:"node",args:["tree.cjs"]})
            .execute(AbortSignal.timeout(10000),(channel,text)=>process[channel].write(text));`],
        { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
        t.after(() => { if (harness.exitCode === null && harness.signalCode === null) harness.kill(); });
        const exited = once(harness, "exit");
        let output = "";
        for await (const chunk of harness.stdout) {
          output += chunk;
          if (output.includes("descendant-ready")) { harness.kill(); break; }
        }
        await exited;
        assert.match(output, /descendant-ready/);
      } else {
        const stop = new AbortController();
        let output = "";
        const result = await prepareCommand(workspace, "personal", { command: "node", args: ["tree.cjs"] })
          .execute(AbortSignal.any([stop.signal, AbortSignal.timeout(10000)]), (_channel, text) => {
            output += text;
            if (output.includes("descendant-ready")) stop.abort();
          });
        assert.equal(result.code, "cancelled");
        assert(stop.signal.aborted, JSON.stringify(result));
      }
      await new Promise(resolve => setTimeout(resolve, 750));
      const snapshot = await readFile(marker, "ascii");
      await new Promise(resolve => setTimeout(resolve, 500));
      assert.equal(await readFile(marker, "ascii"), snapshot);
    });
  }
}

if (["linux", "win32"].includes(process.platform)) {
  test("restricted commands enforce wall-clock limits without a caller deadline", { timeout: 75000 }, async t => {
    const { workspace } = await fixture(t);
    if (!await requireRestrictedSandbox(t, workspace)) return;
    const watchdog = new AbortController();
    t.after(() => watchdog.abort());
    const started = performance.now();
    const result = await prepareCommand(workspace, "restricted", {
      command: "node", args: ["-e", "console.log('deadline-fixture-ready');setInterval(()=>{},1000)"],
    }).execute(watchdog.signal, () => {});
    assert.equal(result.stdout.includes("deadline-fixture-ready"), true, result.message ?? result.code);
    assert.equal(result.code, "command_timeout", JSON.stringify(result));
    assert(performance.now() - started >= 58000 && performance.now() - started < 70000);
  });
}
