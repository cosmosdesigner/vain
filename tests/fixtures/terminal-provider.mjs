import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer } from "node:http";
import { changedFiles, snapshot } from "../dto-acceptance.mjs";
import { SqliteSessionStore } from "../../build/host/sqlite-session-store.js";

if (["seed", "seed-activity", "seed-fork"].includes(process.argv[2])) {
  const [, , , workspace, database] = process.argv;
  const store = new SqliteSessionStore(database, { workspace: realpathSync(workspace), profile: "personal" });
  const id = "long-pty-session";
  await store.withWriter(id, true, async () => {
    for (let i = 0; i < (process.argv[2] === "seed-fork" ? 3 : 420); i++) {
      const turnId = `seed-${i}`;
      const make = (type, data) => ({ id: randomUUID(), sessionId: id, turnId, type, data });
      await store.appendEvents(id, turnId, [
        make("start", { instruction: `Recorded request ${i}`, provider: "ollama-native",
          model: "fixture-auto", workspace: realpathSync(workspace), profile: "personal" }),
        make("model-round", { round: 1 }),
        make("delta", { delta: `Historical answer ${i}` }),
        make("complete", { status: "completed", reason: "final_answer", rounds: 1, calls: 0 }),
      ]);
    }
    if (process.argv[2] === "seed-activity") {
      const turnId = "synthetic-private-turn";
      const event = (type, data, callId) => ({ id: randomUUID(), sessionId: id, turnId, type, data, callId });
      await store.appendEvents(id, turnId, [
        event("start", { instruction: "Synthetic private prompt", provider: "ollama-native",
          model: "fixture-auto", workspace: realpathSync(workspace), profile: "personal" }),
        event("tool-call", { toolName: "run", argumentsRaw: '{"command":"synthetic-command","cwd":"/private/synthetic-path"}' },
          "synthetic-private-call"),
        event("tool-result", { result: JSON.stringify({ ok: false, code: "synthetic-private-code", exitCode: 17,
          stdout: "synthetic-private-output" }) }, "synthetic-private-call"),
        event("tool-intent", { toolName: "run", target: { command: "synthetic-interrupted-command" } }, "synthetic-unknown-call"),
        event("delta", { delta: "Synthetic private answer" }),
        event("complete", { status: "blocked", reason: "synthetic-private-reason", rounds: 1, calls: 2, work: {
          state: "blocked_or_interrupted", verification: "unverified", files: ["/private/synthetic-edit"], checks: [],
          unknownEffects: true, untrackedCommands: true, nextStep: "synthetic-private-next-step",
        } }),
      ]);
    }
  });
  store.close();
} else {
  const initial = await snapshot(new URL("./dto-baseline/template", import.meta.url).pathname);
  const routes = new Map(), requests = [];
  const hash = (text) => createHash("sha256").update(text).digest("hex");
  const tool = (name, args) => ({ function: { name, arguments: args } });
  const read = changedFiles.map((path) => tool("read", { path }));
  const run = (command, args) => tool("run", { command, args });
  const changes = [
    ["src/account.ts", "  displayName: string;", "  displayName: string;\n  locale?: string;"],
    ...["src/profile.ts", "src/notification.ts"].map((p) => [p, "return account.displayName;", "return account.locale ?? account.displayName;"]),
    ["src/profile.test.ts", initial["src/profile.test.ts"], initial["src/profile.test.ts"] +
      '\ntest("both consumers use locale when present", () => {\n  const localized = { ...account, locale: "pt-PT" };\n  assert.equal(profileLabel(localized), "pt-PT");\n  assert.equal(notificationRecipient(localized), "pt-PT");\n});\n'],
  ];
  const dto = [read, changes.map(([path, oldText, newText]) =>
    tool("patch", { path, oldText, newText, expectedHash: hash(initial[path]) })), [run("npm", ["test"])]];
  const server = createServer(async (req, res) => {
    if (req.url === "/observations") return res.end(JSON.stringify(requests));
    if (req.url === "/api/tags") {
      requests.push({ operation: "discover" });
      return res.end(JSON.stringify({ models: ["fixture-auto", "fixture-pin"].map((name) => ({ name })) }));
    }
    if (req.url !== "/api/chat") { res.writeHead(404); return res.end(); }
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const { model, messages, tools, options } = JSON.parse(raw);
      assert.equal(options.num_ctx, 131072);
      const last = messages.findLast(({ role }) => role === "user").content;
      const continuationFixture = last === "Edit the partial continuation fixture.";
      if (!continuationFixture || tools?.length) {
        const inspection = /^(?:Read|Inspect|Summarize|Where is) /u.test(last) ||
          last === "User guidance for this turn:\nUse the README evidence only.";
        assert.deepEqual(tools.map(({ function: { name } }) => name), inspection ? ["read", "search"] :
          ["read", "search", "patch", "write", "mkdir", "run"]);
      }
      const allCalls = messages.flatMap(({ tool_calls }) => tool_calls ?? []);
      assert.equal(allCalls.length, messages.filter(({ role }) => role === "tool").length);
      for (let i = 0; i < allCalls.length; i++) {
        assert.equal(allCalls[i].function.name, messages.filter(({ role }) => role === "tool")[i].tool_name);
      }
      const round = routes.get(`${model}:${last}`) ?? 0;
      routes.set(`${model}:${last}`, round + 1);
      requests.push({ operation: "infer", model, round, last });
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      const write = (value) => res.write(JSON.stringify(value) + "\n");
      const finish = (usage = {}) => res.end(JSON.stringify({ done: true, load_duration: 0, ...usage }) + "\n");
      const call = (calls) => { write({ message: { tool_calls: calls }, done: false }); finish(); };
       if (last === "Inspect the steering fixture.") {
         assert.equal(round, 0, "Expected steering in the second request");
         await new Promise((resolve) => setTimeout(resolve, 750));
         return call([tool("read", { path: "README.md" })]);
       } else if (last === "User guidance for this turn:\nUse the README evidence only.") {
         assert(messages.some(({ role, content }) => role === "user" && content === "Inspect the steering fixture."));
         assert(messages.some(({ role, content }) => role === "tool" && content.includes("Steering fixture evidence")));
         write({ message: { content: "Steering evidence verified." } });
       } else if (last === "Inspect the separate follow-up.") {
         write({ message: { content: "Separate follow-up verified." } });
       } else if (continuationFixture) {
        if (round === 0) return call([tool("read", { path: "README.md" })]);
        assert.equal(tools?.length ?? 0, 0);
        write({ message: { content: "Partial investigation captured." } });
      } else if (last.startsWith("Continue the original objective from the previous partial turn.")) {
        assert.equal(model, "fixture-auto");
        assert(messages.some(({ content }) => content === "Edit the partial continuation fixture."));
        assert(messages.some(({ content }) => content.includes("Continuation fixture evidence")));
        write({ message: { content: "Linked continuation verified." } });
      } else if (last.startsWith("Add optional locale")) {
        if (dto[round]) return call(dto[round]);
        const passed = JSON.parse(messages.at(-1).content);
        assert.equal(passed.exitCode, 0);
        write({ message: { content: "DTO fixture verified." } });
        return finish({ prompt_eval_count: 123, eval_count: 9 });
      } else if (last === "Summarize the README file in one line") {
        if (round === 0) return call([tool("read", { path: "README.md" })]);
        const result = JSON.parse(messages.at(-1).content);
        assert.equal(result.ok, true);
        const marker = /README marker: (vain-read-[a-f0-9]{12})/.exec(result.content);
        assert(marker);
        write({ message: { content: marker[1] } });
      } else if (last === "Read the presentation fixture" || last === "Read the scrollback fixture") {
        if (round === 0) return call([tool("read", { path: "README.md" })]);
        assert(JSON.parse(messages.at(-1).content).ok);
        write({ message: { content: "# Answer heading\n\n- Formatted item\n\n```txt\n  code sample\n```\n\n" +
          Array.from({ length: 22 }, (_, i) => `Response line ${i + 1}`).join("\n") + "\nFinal answer boundary." } });
      } else if (last.startsWith("Where is AccountDto.displayName")) {
        if (round === 0) return call(["src/profile.ts", "src/notification.ts"].map((path) => tool("read", { path })));
        assert(messages.slice(-2).every(({ content }) => content.includes("return account.displayName")));
        write({ message: { content: "Both callers: src/profile.ts and src/notification.ts." } });
      } else if (last.startsWith("Fix the failing account consumer test")) {
        const path = "src/profile.test.ts";
        const original = 'assert.equal(profileLabel(account), "Ada");';
        const broken = 'assert.equal(profileLabel(account), "Wrong");';
        if (round === 0) return call([tool("read", { path })]);
        if (round === 1) {
          assert(messages.at(-1).content.includes("Wrong"));
          return call([tool("patch", { path, oldText: broken, newText: original,
            expectedHash: hash(initial[path].replace(original, broken)) })]);
        }
        if (round === 2) return call([run("npm", ["test"])]);
        assert.equal(JSON.parse(messages.at(-1).content).exitCode, 0);
        write({ message: { content: "Repair verified by npm test." } });
       } else if (last.startsWith("Run the tests") || last.startsWith("Rerun the tests")) {
        if (round === 0) return call([run("npm", ["test"])]);
        assert.equal(JSON.parse(messages.at(-1).content).exitCode, 0);
        write({ message: { content: "Resumed verification passed." } });
      } else if (last === "Resume the v1 compatibility fixture.") {
        write({ message: { content: "V1 compatibility turn resumed." } });
      } else if (last.startsWith("Implement replay")) {
        if (round === 0) return call([tool("patch", {
          path: "completed.txt", expectedHash: null, oldText: "", newText: "Edição concluída.\n",
        })]);
        if (round === 1) return call([run("node", ["noisy.mjs"])]);
      } else if (last === "Read the empty presentation fixture") {
        await new Promise((resolve) => setTimeout(resolve, 600));
        return finish();
      } else if (last === "Run the presentation fixture") {
        if (round === 0) return call([run("node", ["--version"])]);
        write({ message: { content: "Approval declined." } });
      } else if (last === "Run the slow presentation fixture") {
        if (round === 0) return call([tool("write", { path: "activity-note.txt", content: "checked\n" })]);
        if (round === 1) {
          assert.equal(JSON.parse(messages.at(-1).content).verified, true);
          return call([run("node", ["activity-check.mjs"])]);
        }
        assert.equal(JSON.parse(messages.at(-1).content).exitCode, 0);
        await new Promise((resolve) => setTimeout(resolve, 450));
        write({ message: { content: "Command finished." } });
      } else if (last.startsWith("Run unfinished")) {
        assert.equal(model, "fixture-auto");
        if (round === 0) return call([run("node", ["resume.mjs"])]);
        assert.equal(JSON.parse(messages.at(-1).content).exitCode, 0);
        write({ message: { content: "Original turn recovered." } });
      } else if (last === "Run the unknown recovery fixture") {
        assert.equal(model, "fixture-auto");
        if (round === 0) return call([run("node", ["resume.mjs"])]);
        assert.equal(JSON.parse(messages.at(-1).content).code, "outcome_unknown");
        write({ message: { content: "No command was replayed." } });
      } else if (last.startsWith("Inspect streaming")) {
        let chunk = 0;
        const timer = setInterval(() => {
          write({ message: { content: `stream frame ${chunk++}\n` } });
          if (chunk === 36) { clearInterval(timer); finish(); }
        }, 24);
        res.on("close", () => clearInterval(timer));
        return;
       } else if (last.startsWith("Read streaming draft\n")) {
         write({ message: { content: "Streaming draft received." } });
       } else if (last.startsWith("Read approval draft\n")) {
         write({ message: { content: "Approval draft received." } });
       } else write({ message: { content: "Queued reply verified." } });
      finish();
    } catch (error) {
      console.error(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1", () => console.log(server.address().port));
}
