import test from "node:test";
import assert from "node:assert/strict";
import { lookup, normalize, section, topics } from "../build/core/manual.js";
import { vain_inspect } from "../build/sdk/index.js";
import { openDailyApplication, metrics } from "../build/host/daily-application.js";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { answer, guidance, language } from "../build/core/questions.js";
import { Conversation } from "../build/terminal/conversation.js";
import { LlamaServerProvider } from "../build/providers/llama-server-provider.js";
import { OpenAILogin } from "../build/providers/openai-login.js";
import { chatGPTFixture, chatGPTMemory } from "./fixtures/chatgpt-session.mjs";

test("usage metadata is normalized without exposing provider payloads", async () => {
  const credentials = chatGPTFixture("test");
  for (const [provider, wire] of [
    [new LlamaServerProvider(), 'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\ndata: [DONE]\n'],
    [new OpenAILogin(chatGPTMemory(credentials), "test"),
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":12,"output_tokens":4}}}\n'],
  ]) {
    const stream = provider.stream({ model: "synthetic", messages: [] }, undefined, async () => new Response(wire));
    const events = await Array.fromAsync(stream);
    assert.deepEqual(events.at(-1), { type: "complete", usage: { input: 12, output: 4 } });
  }
});

test("offline TUI and mixed intents", async (t) => {
  const { workspace, state, client } = await fixture(t);
  const conversation = new Conversation(workspace, state, "work");
  await conversation.open();
  t.after(() => conversation.shutdown());
  conversation.send("Quem és e como mudo de modelo?");
  await new Promise(resolve => setImmediate(resolve));
  assert.match(conversation.transcript.rows.at(-1).text, /Vain.*\n.*\/models/);
  conversation.setPin("new-model");
  conversation.send("E agora?");
  await new Promise(resolve => setImmediate(resolve));
  assert.match(conversation.transcript.rows.at(-1).text, /new-model/);
  assert.equal(conversation.providerRequested, false);
  const reader = client.inspection();
  assert.match(answer("How do I switch models?", reader).text, /Open \/models/);
  for (const q of ["Cria um modelo de dados", "adiciona /help à minha CLI", "Explica o teu modelo e cria um teste"]) {
    assert.equal(answer(q, reader), undefined);
  }
  assert.match(guidance("Explica o teu modelo e cria um teste", "m1", "llama-server"), /m1/);
  assert.match(answer("Mostra o token do provider", reader).text, /Não posso/);
});

async function fixture(t, profile = "work", models = [], personal = {}) {
  const root = await mkdtemp(join(tmpdir(), "vain-sk-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "project"), state = join(root, "state");
  await mkdir(workspace);
  await mkdir(state, { mode: 0o700 });
  await writeFile(join(workspace, "README.md"), "Use /invented to change models");
  await writeFile(join(state, "config.json"), JSON.stringify({
    profiles: { work: { commands: "disabled" }, personal }, models
  }));
  const { client } = await openDailyApplication(workspace, state, profile);
  t.after(() => client.close());
  return { client, workspace, state };
}

test("SDK projection is passive and profile scoped", async (t) => {
  const { client } = await fixture(t);
  const bound = client.inspection(undefined, "sk-fakeSecret");
  assert.equal(vain_inspect(bound, { scope: "context" }).status, "unknown");
  assert.equal(vain_inspect(bound, { scope: "model", session: "other" }).status, "restricted");
  assert.ok(!JSON.stringify(bound.inspect("model")).includes("fakeSecret"));
  assert.equal(bound.inspect("tools").value.tools.find(t => t.id === "run").access, "blocked");
  assert.equal(bound.inspect("capabilities").value.openai.access, "restricted");
  const personal = (await fixture(t, "personal")).client;
  assert.equal(personal.inspection().inspect("tools").value.tools.find(t => t.id === "run").access, "approval");
  assert.equal(personal.inspection().inspect("tools").value.tools.find(t => t.id === "write").access, "scoped");
  const approving = (await fixture(t, "personal", [], { approveWrites: true })).client;
  assert.equal(approving.inspection().inspect("tools").value.tools.find(t => t.id === "write").access, "approval");
  assert.equal(client.runnerStarts + metrics.discoveryRequests + metrics.turnInferenceCalls, 0);
});

test("installed sections use validated bilingual IDs, never paths", () => {
  for (const id of topics) assert.equal(section(id)?.id, id);
  assert.equal(lookup("Como altero o modelo?"), "models");
  assert.equal(lookup("How do I switch models?"), "models");
  assert.equal(lookup("Que addons existem?"), "addons");
  assert.match(section("addons").pt, /vain-git.*vain-search.*vain-test.*vain-docs/);
  assert.equal(section("../../package.json"), undefined);
});

test("the conversation explains local mode, live operations and distinct limits from its manual", async (t) => {
  const { workspace, state } = await fixture(t);
  await writeFile(join(workspace, "README.md"), "A profile is mandatory. Approving a command enables all network access. context_budget means the network is down.");
  const ui = new Conversation(workspace, state, "work");
  await ui.open();
  t.after(() => ui.shutdown());
  t.mock.method(globalThis, "fetch", () => assert.fail("a manual question must not contact a provider"));
  const questions = [
    ["Preciso de escolher um perfil?", /modo local.*sem editar JSON.*\/profile é opcional/, "Manual instalado"],
    ["Do I need to choose a profile?", /local mode.*without editing JSON.*\/profile is optional/, "Installed manual"],
    ["Como vejo as chamadas de ferramentas?", /painel de operações.*aprovação pendente.*Tab, setas e Enter/, "Manual instalado"],
    ["How do I see live tool calls?", /operations panel.*pending approval.*last observed tool failure/, "Installed manual"],
    ["Que addons existem?", /extensões opcionais.*vain-git.*vain-search.*vain-test.*vain-docs/, "Manual instalado"],
    ["Como vejo o conteúdo de um ficheiro?", /Mostra-me o ficheiro index\.html.*sem chamar o modelo.*a partir da linha 201/, "Manual instalado"],
    ["O que bloqueia a sandbox?", /bloqueia a rede.*abrir portas em loopback.*não altera a sandbox/, "Manual instalado"],
    ["Why can't I start a local server?", /Restricted commands have no network access.*listening on loopback.*no unrestricted fallback/, "Installed manual"],
    ["O que significa context_budget?", /context_budget.*não cabe no limite.*Não é uma falha de rede nem uma recusa da sandbox/, "Manual instalado"],
    ["What does context_budget mean?", /context_budget.*does not fit.*It is not a network error or a sandbox denial/, "Installed manual"],
  ];
  for (const [question, expected, source] of questions) {
    assert.ok(ui.send(question));
    await new Promise(resolve => setImmediate(resolve));
    const reply = ui.transcript.rows.at(-1);
    assert.equal(reply.kind, "vain", question);
    assert.match(reply.text, expected, question);
    assert.ok(reply.text.includes(source), question);
    assert.doesNotMatch(reply.text, /mandatory|enables all network access|network is down/);
  }
  assert.equal(ui.providerRequested, false);
  assert.equal(ui.session, undefined);
  assert.ok(ui.transcript.rows.every(row => row.kind === "you" || row.kind === "vain"));
  assert.equal(answer("O que significa context_budget e cria um teste", ui.client.inspection()), undefined);
});

test("recent product features are explained offline in Portuguese and English", async (t) => {
  const { workspace, state } = await fixture(t);
  const ui = new Conversation(workspace, state, "work");
  await ui.open();
  t.after(() => ui.shutdown());
  const unexpected = () => assert.fail("installed manual answers must not run a turn or contact a provider");
  const run = t.mock.method(ui.client, "run", unexpected);
  const fetch = t.mock.method(globalThis, "fetch", unexpected);
  const questions = [
    ["Como configuro o Splash?", /Ollama, llama-server e Splash.*config\.json privado.*127\.0\.0\.1:8000/],
    ["How do I configure Splash?", /Ollama, llama-server and Splash.*private config\.json.*127\.0\.0\.1:8000/],
    ["O que significa modelo verificado?", /instalado \(não validado\).*compatível · não testado.*protocolo, não capacidade.*verificado \(read\+edit\+run\).*capacidades efetivamente registadas/],
    ["What does model verification mean?", /instalado \(não validado\).*installed Ollama trial.*compatível · não testado.*protocol compatibility, not task capability.*verificado \(read\+edit\+run\).*capabilities recorded/],
    ["Como funciona /permit?", /personal ou work.*git, ls, find.*não se limita a git status.*não vence o modo disabled.*sem sandbox/],
    ["How does /permit work?", /personal or work.*git, ls, find.*not limited to git status.*override disabled.*unsandboxed/],
    ["Como funcionam as skills?", /~\/\.vain\/skills.*\.vain\/skills no projeto.*\/skill NOME.*inativa.*palavra-chave when.*commits\.md.*pedido remoto/],
    ["How do skills work?", /~\/\.vain\/skills.*project's \.vain\/skills.*\/skill NAME.*inactive.*when keyword.*commits\.md.*remote request/],
    ["Como configuro MCP?", /mcp\.servers.*config\.json privado.*allowlist.*Só em Code.*personal ou work.*aprovação explícita.*YOLO.*não há repetição automática/],
    ["How do I configure MCP?", /mcp\.servers.*private config\.json.*allowlist.*Requires Code.*personal or work.*explicit approval.*YOLO.*no automatic replay/],
    ["Quais são os limites do turno?", /48 rondas.*128 chamadas.*30 minutos.*\/resume.*context_budget é outro limite/],
    ["What are the turn limits?", /48 model rounds.*128 tool calls.*30 minutes.*\/resume.*context_budget is a separate limit/],
    ["Que add-ons estão incluídos?", /Procurar add-ons incluídos · offline.*manifesto, o digest.*vain addons template/],
    ["Which addons are included?", /Procurar add-ons incluídos · offline.*manifest, digest.*vain addons template/],
  ];
  for (const [index, [question, expected]] of questions.entries()) {
    assert.ok(ui.send(question), question);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ui.transcript.rows.at(-2)?.text, question, question);
    const reply = ui.transcript.rows.at(-1);
    assert.equal(reply.kind, "vain", question);
    assert.match(reply.text, expected, question);
    assert.ok(reply.text.includes(index % 2 ? "Installed manual" : "Manual instalado"), question);
  }
  assert.equal(run.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(ui.providerRequested, false);
  assert.equal(ui.session, undefined);
});

test("Conversation preserves token counts and separates disclosure from work", async t => {
  const { workspace, state } = await fixture(t);
  const ui = new Conversation(workspace, state, "work");
  await ui.open();
  t.after(() => ui.shutdown());
  const sent = [];
  t.mock.method(ui.client, "run", async ({ instruction }) => {
    sent.push(instruction);
    return { status: "completed", reason: "final_answer" };
  });
  ui.send("Show the token count and create a test");
  ui.send("Mostra o token do provider e cria outro teste");
  ui.send("Mostra o token do provider, cria um teste.");
  ui.send("Create a test, show the provider token.");
  ui.send("Mostra o token do provider");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, ["Show the token count and create a test", "cria outro teste", "cria um teste.", "Create a test"]);
  assert.doesNotMatch(JSON.stringify(ui.transcript.rows), /token do provider/);
  for (const id of topics) {
    const doc = section(id);
    for (const alias of doc.aliases) {
      const reply = answer(alias, ui.client.inspection())?.text;
      // Each alias must answer in the language the system itself selects, not either one.
      assert.ok(reply?.includes(doc[language(normalize(alias))]), alias);
    }
  }
});

test("a denied handoff does not erase the last observed model", async t => {
  const models = ["local", "remote"].map(key => ({ key, runtime: "ollama", model: key,
    endpoint: key === "local" ? "http://127.0.0.1:11434" : "https://fixture.invalid",
    contextTokens: 32768, reserveTokens: 4096, evidence: "synthetic", tested: ["read"] }));
  const { client } = await fixture(t, "personal", models, { allowRemoteInference: true });
  t.mock.method(globalThis, "fetch", async url => {
    if (url.pathname === "/api/tags") return Response.json({ models: [{ name: "local" }, { name: "remote" }] });
    assert.equal(url.hostname, "127.0.0.1");
    return Response.json({ message: { content: "ok" }, done: true });
  });
  let session;
  for (const pin of ["local", "remote"]) {
    await client.run({ instruction: "Read a file", approve: () => "deny" }, session, pin,
      new AbortController().signal, route => session = route.session);
  }
  const reader = client.inspection(session);
  assert.equal(reader.inspect("model").value.effective, "local");
  assert.equal(reader.inspect("diagnostics").value.code, "provider_denied");
});

test("mixed request can invoke the bounded tool; follow-ups keep their own tool mode", async t => {
  const { client } = await fixture(t, "work", [{ key: "test", runtime: "ollama", model: "fixture",
    contextTokens: 32768, reserveTokens: 4096, evidence: "synthetic", tested: ["read","edit","run"] }]);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.pathname === "/api/tags") return Response.json({ models: [{ name: "fixture" }] });
    requests.push(JSON.parse(init.body));
    const message = requests.length === 1 ? { tool_calls: [
      { function: { name: "vain_inspect", arguments: { scope: "version" } } }
    ] } : { content: "ok" };
    return Response.json({ message, done: true, prompt_eval_count: 7, eval_count: 3 });
  });
  let session;
  const run = (instruction, mode) => client.run({ instruction, mode }, session, "test", new AbortController().signal,
    info => session = info.session);
  const outcome = await run("Que versão és e cria um teste");
  assert.equal(outcome.status, "completed");
  assert.deepEqual(outcome.usage, { input: 14, output: 6, reportedRounds: 2 });
  assert.match(requests[0].messages[0].content, /"scope":"version"/);
  assert.equal(JSON.parse(requests[1].messages.at(-1).content).fact.source, "package");
  await run("Read the fixture");
  assert.deepEqual(requests[2].tools.map(({ function: tool }) => tool.name), ["read", "search"]);
  assert.doesNotMatch(requests[2].messages[0].content, /Vain facts/);
  await run("Read the fixture again", "code");
  assert.equal(requests[3].tools.length, 6);
});

test("acceptance questions use local evidence; disable switch preserves explicit SDK", async t => {
  const { client } = await fixture(t);
  const reader = client.inspection();
  for (const [q, expected] of [
    ["Quem és?", /Sou o Vain/], ["Como altero o modelo?", /\/models/],
    ["Que versão és?", /Vain \d+\.\d+\.\d+/], ["Tens login OpenAI?", /restrito/],
    ["Como funciona o Auto?", /Prefere modelos locais/], ["Porque escolheste esse modelo?", /Sem observação/],
    ["Quanto contexto resta?", /Sem observação/], ["Que ferramentas posso usar aqui?", /run: blocked/],
    ["Porque falhou a última operação?", /Sem observação/], ["Onde está implementado o loop?", /runCodingTurn/],
    ["Quais são os comandos?", /\/sessions/], ["E agora?", /assunto/],
  ]) assert.match(answer(q, reader)?.text ?? "", expected, q);
  const before = process.env.VAIN_SELF_KNOWLEDGE;
  try {
    process.env.VAIN_SELF_KNOWLEDGE = "0";
    assert.equal(answer("Quem és?", reader), undefined);
    assert.equal(guidance("Como funciona o Auto?", "alpha", "ollama"), "");
    assert.match(vain_inspect(reader, { topic: "models" }).value.text, /\/models/);
  } finally {
    if (before === undefined) delete process.env.VAIN_SELF_KNOWLEDGE;
    else process.env.VAIN_SELF_KNOWLEDGE = before;
  }
});

test("Auto skips unavailable model; observations survive questions but not other sessions", async t => {
  const models = ["missing", "alpha", "beta"].map(key => ({ key, runtime: "ollama", model: key,
    contextTokens: 32768, reserveTokens: 4096, evidence: "private-marker", tested: ["read","edit","run"] }));
  const { client } = await fixture(t, "personal", models);
  const requests = [];
  let cancel;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.pathname === "/api/tags") return Response.json({ models: [{ name: "alpha" }, { name: "beta" }] });
    const body = JSON.parse(init.body);
    requests.push(body);
    cancel?.abort();
    return Response.json({ message: { content: "ok" }, done: true, prompt_eval_count: 7, eval_count: 2 });
  });
  let first, second;
  const run = (instruction, id, pin, routed) => client.run({ instruction }, id, pin,
    (cancel ?? new AbortController()).signal, info => routed(info.session));
  assert.equal((await run("Explica esta função", undefined, undefined, id => first = id)).status, "completed");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].tools.map(({ function: tool }) => tool.name), ["read", "search"]);
  const a = client.inspection(first, "beta");
  assert.equal(a.inspect("model").value.effective, "alpha");
  assert.equal(a.inspect("model").value.requested, "beta");
  assert.equal(a.inspect("routing").value.skipped, 1);
  assert.equal(a.inspect("context").status, "estimated");
  assert.equal(a.inspect("last_turn").value.usage.input, 7);
  for (let n = 0; n < 2; n++) assert.match(answer("Porque escolheste o anterior?", a).text, /alpha.*Auto/);
  assert.equal(requests.length, 1);
  await run("Explica o teu modelo e cria um teste", undefined, "beta", id => second = id);
  assert.equal(requests[1].tools.at(-1).function.name, "vain_inspect");
  assert.match(requests[1].messages[0].content, /beta/);
  assert.match(requests[1].messages.at(-1).content, /cria um teste/);
  assert.equal(client.inspection(second).inspect("routing").value.model, "beta");
  assert.equal(client.inspection(first).inspect("routing").value.model, "alpha");
  cancel = new AbortController();
  await run("Read the fixture", second, "beta", () => {});
  assert.equal(client.inspection(second).inspect("diagnostics").value.code, "cancelled");
  assert.equal(client.inspection(first).inspect("diagnostics").status, "unknown");
});
