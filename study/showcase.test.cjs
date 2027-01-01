"use strict";

const assert = require("node:assert/strict");
const { readFileSync, statSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const { runInNewContext } = require("node:vm");

const load = name => readFileSync(join(__dirname, name), "utf8");
const html = load("index.html");
const idOf = tag => tag.match(/\bid="([^"]+)"/)?.[1];
const hasHidden = tag => /\shidden(?:\s|>)/.test(tag);
const articles = [...html.matchAll(/(<article\b[^>]*\bdata-outcome[^>]*>)([\s\S]*?)<\/article>/g)];
const inputs = [...html.matchAll(/<input\b[^>]*\bname="outcome"[^>]*>/g)].map(([tag]) => tag);

test("the public page has no guide links or assets and links only to sections and versioned references", () => {
  assert.match(html, /<html lang="en">/);
  assert.equal((html.match(/<h1\b/g) ?? []).length, 1);
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => id);
  assert.equal(new Set(ids).size, ids.length);
  for (const [, target] of html.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
    if (target.startsWith("#")) {
      assert.ok(ids.includes(target.slice(1)), target);
    } else {
      assert.match(target, /^(?:mark\.svg|showcase\.(?:css|js)|\.\.\/(?:[a-z-]+\.md|package\.json|packages\/sdk\/(?:package|tsconfig)\.json|src\/[a-z0-9/.-]+\.ts|tests\/[a-z0-9/.-]+\.(?:py|mjs)))$/);
      assert.ok(statSync(join(__dirname, target)).isFile(), target);
    }
  }
  assert.deepEqual([...html.matchAll(/<script\b[^>]*>/g)].map(([tag]) => tag), ['<script defer src="showcase.js">']);
  const publicAssets = [html, load("showcase.css"), load("showcase.js")].join("\n");
  assert.doesNotMatch(publicAssets, /guia\.html|project-history\.js|study-core\.js|vain-study:v1|localStorage|sessionStorage/);
  assert.doesNotMatch(publicAssets, /sidebar-progress|#licoes|#pratica|sessoes-reais-do-vain|22 sessões|54 turnos|27 eventos de compactação/);
});

test("all walkthrough branches and their evidence are readable without JavaScript", () => {
  assert.match(html, /<fieldset id="demo-choices" hidden>/);
  assert.match(html, /<p class="sr-only" id="demo-status" role="status">/);
  assert.equal(inputs.length, 3);
  assert.equal(articles.length, 3);
  for (const [tag, body] of articles.map(([, tag, body]) => [tag, body])) {
    assert.equal(hasHidden(tag), false);
    assert.match(body, /<h3>[^<]+<\/h3>/);
    assert.match(body, /Evidence:[\s\S]*<a class="reference" href="\.\.\//);
  }
  assert.deepEqual(inputs.map(tag => {
    const [, value, controls] = tag.match(/value="([^"]+)"[^>]*aria-controls="([^"]+)"/);
    assert.equal(value, controls);
    return value;
  }), articles.map(([, tag]) => idOf(tag)));
});

test("the SDK is a main navigation item and every lifecycle stage opens a keyboard-focusable detail", () => {
  assert.match(html, /<nav aria-label="Primary navigation">[\s\S]*?<a[^>]*href="#sdk">SDK architecture<\/a>[\s\S]*?<\/nav>/);
  const flow = html.match(/<figure\b[^>]*\bid="sdk-flow">([\s\S]*?)<\/figure>/)[1];
  const stages = [...flow.matchAll(/href="#(sdk-[a-z-]+)"/g)].map(([, id]) => id);
  assert.deepEqual(stages, ["sdk-api", "sdk-package", "sdk-lifecycle", "sdk-invocation", "sdk-worker", "sdk-broker", "sdk-return"]);
  for (const stage of [...stages, "sdk-boundaries", "sdk-consumers"]) {
    assert.match(html, new RegExp(`<\\w+ id="${stage}" tabindex="-1"[^>]*>[\\s\\S]*?<h3[^>]*>[^<]+<\\/h3>`));
  }
});

test("C4 diagrams use native keyboard selection, scroll regions and named, directed SVGs without JavaScript", () => {
  const css = load("showcase.css");
  assert.match(html, /<fieldset class="c4-select" aria-describedby="c4-help">/);
  const levels = [...html.matchAll(/<input id="level-(c[1-4])" type="radio" name="c4-level" aria-controls="c4-\1"( checked)?>/g)];
  assert.deepEqual(levels.map(([, level]) => level), ["c1", "c2", "c3", "c4"]);
  assert.deepEqual(levels.filter(([, , checked]) => checked).map(([, level]) => level), ["c1"]);
  for (const [, level] of levels) {
    assert.match(html, new RegExp(`<label for="level-${level}">[^<]+</label>`));
    const panel = html.match(new RegExp(`<figure class="c4-panel" id="c4-${level}">([\\s\\S]*?)</figure>`))[1];
    assert.match(panel, new RegExp(`tabindex="0" role="region" aria-labelledby="caption-${level}"`));
    assert.match(panel, new RegExp(`<svg[^>]*role="img" aria-labelledby="title-${level} desc-${level}">`));
    assert.match(panel, new RegExp(`<title id="title-${level}">[^<]+</title>`));
    assert.match(panel, new RegExp(`<desc id="desc-${level}">[^<]+</desc>`));
    assert.match(panel, new RegExp(`marker-end="url\\(#arrow-${level}\\)"`));
    assert.match(panel, /class="c4-edge-label"/);
    assert.ok(css.includes(`#level-${level}:checked ~ #c4-${level}`));
  }
  assert.match(css, /\.c4-canvas\s*\{[^}]*overflow:\s*auto/);
  assert.match(css, /\.c4-select > input:focus-visible \+ label/);
});

test("the cutover measurements show denominators and separate simulated cases from model timing", () => {
  const results = html.slice(html.indexOf('<section class="section results"'));
  assert.match(results, /n=1[\s\S]*154\.62 ms[\s\S]*filesystem cache was kept/);
  assert.match(results, /n=30[\s\S]*182\.40 ms[\s\S]*174\.00–184\.13 ms/);
  assert.match(results, /n=33 characters[\s\S]*20\.92 ms[\s\S]*20\.95 ms[\s\S]*0 lost characters/);
  assert.match(results, /31 launches with an unavailable endpoint[\s\S]*0 startup HTTP/);
  assert.match(results, /protocol fixture, not measurements of a real model/);
  assert.equal((results.match(/<th scope="row">/g) ?? []).length, 5);
});

test("the shipped script displays and announces the branch selected by native radio controls", () => {
  const radios = inputs.map(tag => ({
    name: "outcome",
    value: tag.match(/\bvalue="([^"]+)"/)[1],
    checked: /\schecked(?:\s|>)/.test(tag),
  }));
  assert.equal(radios.filter(radio => radio.checked).length, 1);
  const outcomes = articles.map(([, tag, body]) => ({
    id: idOf(tag),
    hidden: hasHidden(tag),
    querySelector(selector) {
      assert.equal(selector, "h3");
      return { textContent: body.match(/<h3>([^<]+)<\/h3>/)[1] };
    },
  }));
  const status = { textContent: "" };
  let change;
  const choices = {
    hidden: true,
    querySelector(selector) {
      assert.equal(selector, 'input[name="outcome"]:checked');
      return radios.find(radio => radio.checked);
    },
    addEventListener(type, handler) {
      assert.equal(type, "change");
      change = handler;
    },
  };
  const document = {
    getElementById: id => ({ "demo-choices": choices, "demo-status": status })[id],
    querySelectorAll(selector) {
      assert.equal(selector, "[data-outcome]");
      return outcomes;
    },
  };
  runInNewContext(load("showcase.js"), { document }, { filename: "showcase.js" });
  const visible = () => outcomes.filter(outcome => !outcome.hidden).map(outcome => outcome.id);
  assert.equal(choices.hidden, false);
  assert.deepEqual(visible(), ["approved"]);
  assert.equal(status.textContent, "");
  for (const value of ["denied", "interrupted", "approved"]) {
    const target = radios.find(radio => radio.value === value);
    for (const radio of radios) radio.checked = radio === target;
    change({ target });
    assert.deepEqual(visible(), [value]);
    assert.equal(status.textContent, `Outcome: ${outcomes.find(outcome => outcome.id === value).querySelector("h3").textContent}.`);
  }
  change({ target: { name: "outcome", value: "invalid", checked: true } });
  assert.deepEqual(visible(), ["approved"]);
});
