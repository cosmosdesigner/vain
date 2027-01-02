import assert from "node:assert/strict";
import test from "node:test";
import { inferSessionName } from "../build/terminal/transcript.js";

// A user turn is any row with kind "you". The topic comes from the most recent
// user turn, and only once enough turns exist to reveal it.
const turn = (text, extra = {}) => ({ id: "u", kind: "you", text, ...extra });

test("stays unnamed until the third user turn", () => {
  assert.equal(inferSessionName([turn("olá")]), undefined);
  assert.equal(inferSessionName([turn("olá"), turn("ainda não")]), undefined);
  // Fewer than three turns: no name yet, even with other row kinds mixed in.
  assert.equal(inferSessionName([
    turn("primeira"), { id: "a", kind: "vain", text: "resposta" }, turn("segunda"),
  ]), undefined);
});

test("derives a name from the latest user turn once three have arrived", () => {
  const rows = [
    turn("quero criar uma feature"),
    { id: "a", kind: "vain", text: "claro" },
    turn("depois adicionas testes"),
    { id: "b", kind: "vain", text: "já está" },
    turn("depois adicionas testes"),
  ];
  assert.equal(inferSessionName(rows), "depois adicionas testes");
});

test("ignores assistant and tool rows when counting turns", () => {
  const rows = [
    turn("primeira mensagem"),
    { id: "t", kind: "tool", text: "a action" },
    { id: "v", kind: "vain", text: "resposta" },
    turn("segunda"),
    { id: "m", kind: "mark", text: "some status" },
    turn("terceira"),
  ];
  assert.equal(inferSessionName(rows), "terceira");
});

test("collapses whitespace and caps the length", () => {
  const long = "  ajuda a arranjar  esta tarefa de  merda de longa  ";
  const name = inferSessionName([turn("a"), turn("b"), turn(long)]);
  assert.equal(name, "ajuda a arranjar esta tarefa de merda de longa");
  assert.equal(name.length, 46);
});

test("trims a topic that is only whitespace", () => {
  // A name that would be empty after trimming falls back to undefined.
  assert.equal(inferSessionName([turn("ok"), turn("ok"), turn("   ")], 1), undefined);
});

test("honours a custom message threshold", () => {
  const rows = [turn("a"), turn("b"), turn("c")];
  assert.equal(inferSessionName(rows, 5), undefined);
  assert.equal(inferSessionName(rows, 3), "c");
  assert.equal(inferSessionName(rows, 2), "c");
});

test("returns undefined for an empty conversation", () => {
  assert.equal(inferSessionName([]), undefined);
});