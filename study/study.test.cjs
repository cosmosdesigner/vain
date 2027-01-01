"use strict";

const assert = require("node:assert/strict");
const { statSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { compileFunction, runInNewContext } = require("node:vm");
const test = require("node:test");
const coreModule = { exports: {} };
const corePath = join(__dirname, "study-core.js");
compileFunction(readFileSync(corePath, "utf8"), ["module"], { filename: corePath })(coreModule);
const core = coreModule.exports;

const html = readFileSync(join(__dirname, "guia.html"), "utf8");
const scripts = [...html.matchAll(/<script defer src="([^"]+)"><\/script>/g)].map(match => match[1]);
const browser = { window: {} };
for (const script of scripts.slice(0, scripts.indexOf("app.js"))) {
  runInNewContext(readFileSync(join(__dirname, script), "utf8"), browser, { filename: script });
}
const lessons = JSON.parse(JSON.stringify(browser.window.VAIN_LESSONS));

test("the offline guide loads classic local scripts and assets and links back to the showcase", () => {
  assert.ok(html.includes('lang="pt-PT"'));
  assert.ok(html.includes('href="index.html"'));
  assert.equal((html.match(/<script\b/g) ?? []).length, scripts.length);
  assert.equal(scripts[0], "content.js");
  assert.deepEqual(scripts.slice(-2), ["study-core.js", "app.js"]);
  assert.equal(typeof browser.window.VainStudy.openProgress, "function");
  for (const asset of [...scripts, "styles.css", "branch.svg", "mark.svg"]) {
    assert.match(asset, /^[a-z][a-z.-]+$/);
    assert.ok(statSync(join(__dirname, asset)).isFile(), asset);
  }
});

test("the actual guide app renders the overview and section routes from the file entry point", () => {
  const nodes = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, {
    addEventListener() {}, setAttribute() {},
    querySelector(selector) {
      assert.equal(selector, "h1");
      assert.match(this.innerHTML, /<h1>/);
      return { focus() {} };
    },
  }]));
  const listeners = new Map();
  let storageAccesses = 0;
  const context = {
    document: {
      getElementById: id => nodes.get(id),
      body: { classList: { toggle() {} } },
      querySelector: selector => selector === ".skip-link" && { addEventListener() {} },
      querySelectorAll: selector => {
        assert.ok(selector === "[data-icon]" || selector === "[data-nav]");
        return [];
      },
      addEventListener() {},
    },
    window: {
      location: { hash: "" },
      addEventListener: (type, listener) => listeners.set(type, listener),
      scrollTo() {},
      get localStorage() { storageAccesses++; throw new Error("storage not permitted from file URLs"); },
    },
  };
  for (const script of scripts) {
    runInNewContext(readFileSync(join(__dirname, script), "utf8"), context, { filename: script });
  }
  const view = nodes.get("view");
  assert.match(view.innerHTML, /Estuda o Vain/);
  for (const [hash, heading] of [
    ["#licao/sessoes-reais-do-vain", /O que as sessões reais mostram/],
    ["#fluxo", /Anatomia de um turno/],
    ["#pratica", /Prática de entrevista/],
    ["#pesquisa/SQLite", /encontradas? para «SQLite»/],
  ]) {
    context.window.location.hash = hash;
    listeners.get("hashchange")();
    assert.match(view.innerHTML, heading);
  }
  assert.equal(storageAccesses, 1);
  assert.match(nodes.get("storage-note").textContent, /só fica nesta página/);
});

test("all shipped lessons have distinct IDs, readable content and resolvable local sources", () => {
  assert.ok(lessons.length > 1);
  const ids = new Set();
  const substantive = value => typeof value === "string" && value.trim().length > 0;
  for (const lesson of lessons) {
    assert.ok(substantive(lesson.id) && !ids.has(lesson.id), lesson.id);
    ids.add(lesson.id);
    for (const field of ["title", "category", "summary"]) assert.ok(substantive(lesson[field]), `${lesson.id}: ${field}`);
    assert.ok(Number.isInteger(lesson.minutes) && lesson.minutes > 0, lesson.id);
    assert.ok(Array.isArray(lesson.sections) && lesson.sections.length, lesson.id);
    for (const { title, body } of lesson.sections) {
      assert.ok(substantive(title) && substantive(body) && !/^placeholder$/i.test(body.trim()), lesson.id);
    }
    assert.ok(Array.isArray(lesson.questions) && lesson.questions.length, lesson.id);
    for (const { q, a } of lesson.questions) assert.ok(substantive(q) && substantive(a), lesson.id);
    assert.ok(Array.isArray(lesson.sources) && lesson.sources.length, lesson.id);
    for (const source of lesson.sources) {
      assert.ok(core.sourceUrl(source), `${lesson.id}: ${source}`);
      assert.ok(statSync(join(__dirname, "..", source)).isFile(), source);
    }
  }
});

test("routing is usable from file fragments, including encoded values and malformed links", () => {
  assert.deepEqual(core.parseRoute(""), { page: "inicio" });
  assert.deepEqual(core.parseRoute("#licao/sess%C3%A3o%2Fturno"), { page: "licao", id: "sessão/turno" });
  assert.deepEqual(core.parseRoute("#pratica/introducao"), { page: "pratica", lessonId: "introducao" });
  assert.deepEqual(core.parseRoute("#pesquisa/src%2Fcore"), { page: "pesquisa", query: "src/core" });
  assert.deepEqual(core.parseRoute("#pesquisa"), { page: "pesquisa", query: "" });
  assert.deepEqual(core.parseRoute("#licao/%FF"), { page: "inicio" });
});

test("search is case and accent insensitive, and matches all terms across lesson fields", () => {
  const [first] = lessons;
  const token = value => value.match(/[\p{L}]+/u)[0];
  const query = `${token(first.title).toUpperCase()} ${first.sources[0]}`.normalize("NFD").replace(/\p{M}/gu, "");
  assert.ok(core.searchLessons(lessons, query).includes(first));
  assert.deepEqual(core.searchLessons(lessons, `${query} xyzsemcorrespondenciaabc`), []);
  assert.deepEqual(core.searchLessons(lessons, " \n "), []);
  assert.ok(core.searchLessons(lessons, token(first.questions[0].a)).includes(first));
});

test("progress preserves valid completions and assessments across reloads only", () => {
  const storage = {
    values: new Map(),
    getItem(key) { return this.values.get(key) ?? null; },
    setItem(key, value) { this.values.set(key, value); },
  };
  const [first, second] = lessons;
  const [question] = core.questionsFor(lessons, first.id);
  const progress = core.openProgress(lessons, () => storage);
  assert.equal(core.recommendation(lessons, progress.value).kind, "start");
  progress.update({ last: first.id });
  assert.deepEqual(core.recommendation(lessons, progress.value), { kind: "resume", lesson: first });
  progress.update({ completed: [first.id, first.id, "removed"], assessments: { [question.key]: "review", invalid: "known" } });
  assert.deepEqual([...storage.values.keys()], ["vain-study:v1"]);
  const reopened = core.openProgress(lessons, () => storage);
  assert.deepEqual(reopened.value, { last: first.id, completed: [first.id], assessments: { [question.key]: "review" } });
  assert.deepEqual(core.recommendation(lessons, reopened.value), { kind: "next", lesson: second });
  reopened.update({ completed: lessons.map(lesson => lesson.id) });
  assert.deepEqual(core.recommendation(lessons, reopened.value), { kind: "review" });
});

test("damaged or blocked storage cannot prevent learning in the current page", () => {
  const damaged = core.openProgress(lessons, () => ({ getItem: () => "{", setItem() {} }));
  assert.deepEqual(damaged.value, { last: null, completed: [], assessments: {} });
  assert.equal(damaged.persistent, true);
  const blocked = core.openProgress(lessons, () => { throw new Error("storage not permitted"); });
  const unwritable = core.openProgress(lessons, () => ({ getItem: () => null, setItem() { throw new Error("storage full"); } }));
  for (const progress of [blocked, unwritable]) {
    progress.update({ last: lessons[0].id, completed: [lessons[0].id] });
    assert.deepEqual(progress.value.completed, [lessons[0].id]);
    assert.equal(progress.persistent, false);
  }
});

test("question filters keep the same assessment keys as the full practice deck", () => {
  const all = core.questionsFor(lessons);
  assert.equal(new Set(all.map(question => question.key)).size, all.length);
  for (const lesson of lessons) {
    const filtered = core.questionsFor(lessons, lesson.id);
    assert.deepEqual(filtered, all.filter(question => question.lesson === lesson));
    assert.equal(filtered.length, lesson.questions.length);
  }
});

test("repository links cannot become absolute URLs or traverse directories", () => {
  assert.equal(core.sourceUrl("src/core/coding-turn.ts"), "../src/core/coding-turn.ts");
  for (const path of ["https://example.test/x", "//example.test/x", "../README.md", "src/./example", "src//example", "src/%2e%2e/example", "src\\example", ".hidden", "state/example", "README.md#title"]) {
    assert.equal(core.sourceUrl(path), null, path);
  }
});
