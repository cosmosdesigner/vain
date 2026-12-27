import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, mkdir, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { filePreviewLines } from "../build/terminal/answer.js";
import { Conversation } from "../build/terminal/conversation.js";
import { fileRequest } from "../build/terminal/file-request.js";

async function sendUntil(ui, text, ready) {
  const changes = new EventTarget();
  const unsubscribe = ui.subscribe(() => changes.dispatchEvent(new Event("change")));
  const signal = AbortSignal.timeout(5000);
  try {
    assert(ui.send(text));
    while (!ready()) await once(changes, "change", { signal });
  } finally { unsubscribe(); }
}

test("/show previews UTF-8 files literally, with explicit pagination and no provider or session", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-show-")));
  const workspace = join(root, "workspace"), state = join(root, "state");
  await mkdir(workspace);
  const ui = new Conversation(workspace, state);
  t.after(async () => {
    try { await ui.shutdown(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  t.mock.method(globalThis, "fetch", () => assert.fail("/show must never use a provider"));
  const markdown = "# Heading\r\n\t**literal**\r\n```\r\n\u001b[2Jtyped\r\n";
  await writeFile(join(workspace, "note card.md"), markdown + "repeated\n".repeat(196) + "last\n");
  await writeFile(join(workspace, "sample.html"), "<h1>Local & raw</h1>\n");
  await writeFile(join(workspace, "config.json"), '{"key":true}\n');
  await writeFile(join(workspace, "empty.ts"), "");

  const id = await ui.showFile("note card.md");
  const first = ui.transcript.rows.at(-1);
  assert.equal(first.id, id);
  assert.equal(first.kind, "vain");
  assert.deepEqual(first.filePreview, { path: "note card.md", startLine: 1, endLine: 200, totalLines: 201, truncated: true });
  assert.ok(first.text.startsWith(markdown));
  assert.ok(!first.text.includes("last"));
  const rendered = filePreviewLines(first.filePreview, first.text, 80);
  assert.match(rendered[0].text, /^Local file · note card\.md · lines 1–200 of 201 \(partial\)$/);
  assert.deepEqual(rendered.slice(1, 5), [
    { text: "# Heading", style: "code" }, { text: "    **literal**", style: "code" },
    { text: "```", style: "code" }, { text: "[2Jtyped", style: "code" },
  ]);
  assert.equal(rendered.at(-1).text, 'More: Show "note card.md" from line 201');
  await ui.showFile("--from 201 note card.md");
  const last = ui.transcript.rows.at(-1);
  assert.equal(last.text, "last\n");
  assert.equal(last.filePreview.startLine, 201);
  assert.equal(last.filePreview.truncated, false);
  for (const [file, text] of [["sample.html", "<h1>Local & raw</h1>"], ["config.json", '{"key":true}']]) {
    await ui.showFile(file);
    const row = ui.transcript.rows.at(-1);
    assert.deepEqual(filePreviewLines(row.filePreview, row.text, 80).at(-1), { text, style: "code" });
  }
  await ui.showFile("empty.ts");
  const empty = ui.transcript.rows.at(-1);
  assert.deepEqual(filePreviewLines(empty.filePreview, empty.text, 80), [{ text: "Local file · empty.ts · empty file", style: "heading" }]);
  assert.equal(ui.providerRequested, false);
  assert.equal(ui.session, undefined);
  assert.deepEqual(await readdir(state), []);
});

test("/show obeys read exclusions, rejects binary files and never appends a failed read", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-show-scope-")));
  const workspace = join(root, "workspace"), state = join(root, "state");
  await mkdir(workspace);
  const ui = new Conversation(workspace, state, "work");
  t.after(async () => {
    try { await ui.shutdown(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const outside = join(root, "outside.txt");
  await writeFile(outside, "Synthetic fixture outside the workspace.");
  await writeFile(join(workspace, ".env.example"), "SYNTHETIC=true");
  await writeFile(join(workspace, "binary"), Buffer.from([0]));
  await symlink(outside, join(workspace, "link.txt"));
  for (const [argument, error] of [
    [".env.example", /Ignored or sensitive path/], ["../outside.txt", /Parent traversal/],
    [outside, /workspace-relative path/], ["link.txt", /Symbolic and hard links/], ["binary", /not UTF-8 text/],
    ["--from 0 binary", /positive starting line/], ["--from binary", /Use \/show/], ["", /Use \/show/],
  ]) await assert.rejects(ui.showFile(argument), error);
  assert.deepEqual(ui.transcript.rows, []);
  assert.equal(ui.providerRequested, false);
});

test("a conversational file preview stays out of the journal and the next inference request", { timeout: 10000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-show-session-")));
  const workspace = join(root, "workspace"), state = join(root, "state");
  await Promise.all([mkdir(workspace), mkdir(state, { mode: 0o700 })]);
  await writeFile(join(state, "config.json"), JSON.stringify({ models: [{
    key: "fixture", runtime: "ollama", model: "fixture:latest", evidence: "synthetic",
    contextTokens: 32768, reserveTokens: 2048, tested: ["read", "edit", "run"],
  }] }));
  const marker = "synthetic-preview-only-marker";
  await writeFile(join(workspace, "preview.md"), marker);
  const ui = new Conversation(workspace, state, "work");
  t.after(async () => {
    try { await ui.shutdown(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, "http://127.0.0.1:11434");
    if (url.pathname === "/api/tags") return Response.json({ models: [{ name: "fixture:latest" }] });
    assert.equal(url.pathname, "/api/chat");
    requests.push(JSON.parse(init.body));
    return new Response('{"message":{"content":"Synthetic model reply."},"done":true}\n');
  });
  await ui.open();
  let session;
  const initial = await ui.client.run({ instruction: "Summarize the synthetic workspace." }, undefined, "fixture",
    AbortSignal.timeout(5000), (route) => { session = route.session; });
  assert.equal(initial.status, "completed");
  ui.session = session;
  const before = await ui.client.historyPage(session);
  await sendUntil(ui, "Mostra-me o ficheiro `preview.md` na conversa.", () => ui.transcript.rows.at(-1)?.filePreview?.path === "preview.md");
  assert.equal(ui.transcript.rows.at(-1).text, marker);
  assert.equal(requests.length, 1);
  assert.deepEqual(await ui.client.historyPage(session), before);

  await sendUntil(ui, "Mostra src/app.ts e corrige a formatação.", () => ui.notice.includes("completed · final_answer"));
  assert.equal(ui.session, session);
  assert.equal(requests.length, 2);
  const outbound = JSON.stringify(requests[1].messages);
  assert.match(outbound, /Summarize the synthetic workspace.*Mostra src\/app\.ts e corrige a formatação/);
  assert.doesNotMatch(outbound, /\/show|preview\.md|synthetic-preview-only-marker/);
  assert.doesNotMatch(JSON.stringify(await ui.client.historyPage(session)), /\/show|preview\.md|synthetic-preview-only-marker/);

  const started = Promise.withResolvers();
  const read = Promise.withResolvers();
  t.mock.method(ui.client, "readPreview", (path) => {
    assert.equal(path, "missing.md");
    started.resolve();
    return read.promise;
  });
  const following = ["Show me the file permissions", "Show the file list"];
  const changes = new EventTarget();
  const unsubscribe = ui.subscribe(() => changes.dispatchEvent(new Event("change")));
  const deadline = AbortSignal.timeout(5000);
  try {
    assert(ui.send("Mostra missing.md"));
    await started.promise;
    for (const prompt of following) assert(ui.send(prompt));
    await new Promise(setImmediate);
    assert.equal(requests.length, 2, "no model request can overtake a pending preview");
    assert.deepEqual(ui.queued, following);
    read.reject(new Error("Synthetic read failure"));
    while (requests.length < 4 || ui.state !== "idle") await once(changes, "change", { signal: deadline });
  } finally {
    read.resolve({ path: "missing.md", startLine: 1, endLine: 0, totalLines: 0, truncated: false, content: "" });
    unsubscribe();
  }
  assert.equal(ui.session, session);
  assert.deepEqual(ui.queued, []);
  assert.deepEqual(requests.slice(2).map(({ messages }) => messages.findLast(({ role }) => role === "user").content), following);
  assert.doesNotMatch(JSON.stringify(requests.slice(2)), /missing\.md|preview\.md|synthetic-preview-only-marker/);
  const failure = ui.transcript.rows.findIndex(({ text }) => text === "Synthetic read failure");
  assert.ok(failure !== -1 && failure < ui.transcript.rows.findIndex(({ text }) => text === following[0]));
});

test("only explicit single-file display prompts are recognized as local previews", () => {
  for (const [input, path, startLine] of [
    ["Podes mostrar-me o conteúdo do ficheiro index.html?", "index.html", 1],
    ["Mostra o código de `src/App.ts` na conversa.", "src/App.ts", 1],
    ['Quero ver "notes card.md" a partir da linha 12.', "notes card.md", 12],
    ["Show me the contents of the file README", "README", 1],
    ['Show "docs/hello world.txt" from line 201', "docs/hello world.txt", 201],
  ]) assert.deepEqual(fileRequest(input), { path, startLine });
  for (const input of [
    "Mostra o HTML", "Mostra o conteúdo de memória", "Mostra index.html e src/main.ts",
    "Show me the file permissions", "Show the file list", "Mostra o ficheiro permissões",
    "Mostra `index.html` e corrige o título", "Show main.ts and explain it", "Show https://example.invalid/a",
    "Mostra index.html\nAltera também o título",
  ]) assert.equal(fileRequest(input), undefined, input);
});

test("a denied conversational preview reports the read error without falling back to the model", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-show-denied-")));
  const workspace = join(root, "workspace"), state = join(root, "state");
  await mkdir(workspace);
  const ui = new Conversation(workspace, state);
  t.after(async () => {
    try { await ui.shutdown(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  t.mock.method(globalThis, "fetch", () => assert.fail("a local denial must never reach the provider"));
  await sendUntil(ui, "Mostra ../outside.txt", () => ui.transcript.rows.at(-1)?.kind === "vain");
  assert.match(ui.transcript.rows.at(-1).text, /Parent traversal is not allowed/);
  assert.equal(ui.providerRequested, false);
  assert.deepEqual(await readdir(state), []);
});
