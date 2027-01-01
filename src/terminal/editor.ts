import stringWidth from "string-width";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export const printable = (text: string) => text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ")
  // Never send terminal controls, C1 or bidi overrides from a model, tool or paste.
  .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
export type Draft = { text: string; cursor: number };
export const emptyDraft: Draft = { text: "", cursor: 0 };
export const maxDraft = 32768;
const boundaryAtOrAfter = (text: string, index: number) => {
  const found = segmenter.segment(text).containing(index);
  return found && found.index < index ? found.index + found.segment.length : index;
};

export function edit(draft: Draft, action: "left" | "right" | "home" | "end" | "backspace" | "delete" | "up" | "down" | "insert", value = ""): Draft {
  const { text, cursor } = draft;
  const before = () => segmenter.segment(text).containing(cursor - 1)?.index ?? 0;
  const after = () => cursor < text.length ? boundaryAtOrAfter(text, cursor + 1) : text.length;
  const remove = (from: number, to: number) => {
    const joined = text.slice(0, from) + text.slice(to);
    return { text: joined, cursor: boundaryAtOrAfter(joined, from) };
  };
  const start = cursor === 0 ? 0 : text.lastIndexOf("\n", cursor - 1) + 1;
  const next = text.indexOf("\n", cursor);
  const end = next === -1 ? text.length : next;
  switch (action) {
    case "left": return { text, cursor: before() };
    case "right": return { text, cursor: after() };
    case "home": return { text, cursor: start };
    case "end": return { text, cursor: end };
    case "backspace": return remove(before(), cursor);
    case "delete": return remove(cursor, after());
    case "up":
    case "down": {
      if (action === "up" ? start === 0 : end === text.length) return draft;
      const target = action === "up" ? start === 1 ? 0 : text.lastIndexOf("\n", start - 2) + 1 : end + 1;
      const stop = action === "up" ? start - 1 : text.indexOf("\n", target);
      const column = stringWidth(text.slice(start, cursor));
      let offset = target, width = 0;
      for (const { segment } of segmenter.segment(text.slice(target, stop < 0 ? undefined : stop))) {
        width += stringWidth(segment);
        if (width > column) break;
        offset += segment.length;
      }
      return { text, cursor: offset };
    }
    case "insert": {
      const clean = printable(value);
      if (!clean || text.length + clean.length > maxDraft) return draft;
      const joined = text.slice(0, cursor) + clean + text.slice(cursor);
      const index = cursor + clean.length;
      return { text: joined, cursor: boundaryAtOrAfter(joined, index) };
    }
  }
}

/** Volatile recall. Moving back to the newest entry returns the original unsent draft. */
export class PromptHistory {
  private entries: string[] = [];
  private index?: number;
  private original?: Draft;
  constructor(private limit = 50) {}
  reset() { this.index = undefined; this.original = undefined; }
  remember(text: string) {
    this.reset();
    if (text.trim() && text !== this.entries.at(-1)) {
      this.entries.push(text);
      if (this.entries.length > this.limit) this.entries.shift();
    }
  }
  move(current: Draft, change: -1 | 1): Draft {
    if (this.index === undefined) {
      if (change === 1 || !this.entries.length) return current;
      this.index = this.entries.length;
      this.original = current;
    }
    this.index = Math.min(this.entries.length, Math.max(0, this.index + change));
    if (this.index === this.entries.length) {
      const draft = this.original ?? emptyDraft;
      this.reset();
      return draft;
    }
    const text = this.entries[this.index];
    return { text, cursor: text.length };
  }
}

export function wrap(text: string, width: number, cursor?: number) {
  // Printable ASCII and U+00B7 (the label separator) each occupy one cell.
  // Leave room for an end caret; a full row puts it on the next line.
  if ((text.length < width || (text.length === width && cursor !== text.length)) && !/[^ -~\u00b7]/.test(text)) {
    if (cursor === text.length) return [{ before: text, caret: " ", after: "" }];
    if (cursor !== undefined && Number.isInteger(cursor) && cursor >= 0 && cursor < text.length) {
      return [{ before: text.slice(0, cursor), caret: text[cursor], after: text.slice(cursor + 1) }];
    }
    return [{ before: text, caret: "", after: "" }];
  }
  const lines: { before: string; caret: string; after: string }[] = [];
  let before = "", caret = "", after = "", used = 0;
  const flush = () => { lines.push({ before, caret, after }); before = ""; caret = ""; after = ""; used = 0; };
  for (const { index, segment } of segmenter.segment(text)) {
    if (segment === "\n") {
      if (index === cursor) {
        if (used >= width) flush();
        caret = " ";
      }
      flush();
    } else {
      const code = segment.charCodeAt(0);
      const size = segment.length === 1 && code >= 32 && code <= 126 ? 1 : stringWidth(segment);
      if (used > 0 && used + size > width) flush();
      if (index === cursor) caret = segment;
      else if (caret) after += segment;
      else before += segment;
      used += size;
    }
  }
  if (cursor === text.length) {
    if (used >= width) flush();
    caret = " ";
  }
  flush();
  return lines;
}
