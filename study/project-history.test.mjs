import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const load = name => readFileSync(new URL(name, import.meta.url), "utf8");

test("the project history loads between the lesson catalogue and app", () => {
  const html = load("guia.html");
  const scripts = [...html.matchAll(/<script defer src="([^"]+)"><\/script>/gu)]
    .map(match => match[1]);
  const index = scripts.indexOf("project-history.js");
  assert.ok(index > scripts.indexOf("content.js") && index < scripts.indexOf("app.js"));

  const context = createContext({ window: {} });
  runInContext(load("content.js"), context);
  const before = Array.from(context.window.VAIN_LESSONS, lesson => lesson.id);
  runInContext(load("project-history.js"), context);
  const after = Array.from(context.window.VAIN_LESSONS, lesson => lesson.id);
  assert.deepEqual(after, [
    before[0], "sessoes-reais-do-vain", "objetivos-decisoes-e-evolucao", ...before.slice(1),
  ]);
  assert.equal(new Set(after).size, after.length);
  const history = context.window.VAIN_LESSONS[1].sections.map(({ body }) => body).join("\n");
  assert.match(history, /22 sessões, 54 turnos e 54 eventos finais: 35 completed, 15 blocked, 3 cancelled e 1 failed/);
  assert.match(history, /27 eventos de compactação/);
  assert.match(history, /Não apresentes 35\/54 como taxa de sucesso/);
  for (const lesson of context.window.VAIN_LESSONS.slice(1, 3)) {
    assert.ok(lesson.questions.length >= 2);
    for (const path of lesson.sources) {
      assert.ok(existsSync(new URL(`../${path}`, import.meta.url)), `Missing reference: ${path}`);
    }
  }
});
