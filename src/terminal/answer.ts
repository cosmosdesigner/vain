import stringWidth from "string-width";
import { printable, wrap } from "./editor.js";
import { filePreviewTitle, nextFilePage, type FilePreview } from "./transcript.js";

type Style = "prose" | "heading" | "code" | "quote";
type Mark = "bold" | "italic" | "code" | "strike" | "link";
export type AnswerLine = { text: string; style: Style; spans?: { text: string; mark?: Mark }[] };

/** File text is data, never Markdown or an instruction to the terminal. */
export function filePreviewLines(preview: FilePreview, content: string, width: number): AnswerLine[] {
  const lines: AnswerLine[] = wrap(printable(filePreviewTitle(preview)), width)
    .map(({ before }) => ({ text: before, style: "heading" }));
  if (preview.totalLines) {
    lines.push(...wrap(printable(content).replace(/\n$/, ""), width).map(({ before }) => ({ text: before, style: "code" as const })));
  }
  const next = nextFilePage(preview);
  if (next) lines.push(...wrapProse(printable(next), width).map((text) => ({ text, style: "quote" as const })));
  return lines;
}

function inline(raw: string) {
  const marks: { start: number; end: number; mark: Mark }[] = [];
  let text = "", cursor = 0;
  // Mask code before parsing emphasis, keeping UTF-16 offsets into the original.
  const masked = raw.replace(/`[^`]+`/gu, value => "`".repeat(value.length));
  function append(value: string, mark?: Mark) {
    if (!value) return;
    const start = text.length;
    text += value;
    const last = marks.at(-1);
    if (mark && last?.mark === mark && last.end === start) last.end = text.length;
    else if (mark) marks.push({ start, end: text.length, mark });
  }
  function segment(value: string, mark?: Mark) {
    let from = 0;
    for (const code of value.matchAll(/`([^`]+)`/gu)) {
      append(value.slice(from, code.index), mark);
      append(code[1], "code");
      from = code.index + code[0].length;
    }
    append(value.slice(from), mark);
  }
  const pattern = /\*\*([^*]+)\*\*|(?<!\w)__([^_]+)__(?!\w)|~~([^~]+)~~|(?<!\*)\*([^*\s](?:[^*]*[^*\s])?)\*(?!\*)|(?<!\w)_([^_\s](?:[^_]*[^_\s])?)_(?!\w)|\[([^[\]]+)\]\((https?:\/\/[^\s)]+)\)/gu;
  for (const match of masked.matchAll(pattern)) {
    segment(raw.slice(cursor, match.index));
    const [, bold, strong, strike, , , link] = match;
    cursor = match.index + match[0].length;
    if (link) {
      const end = match.index + 1 + link.length;
      segment(raw.slice(match.index + 1, end), "link");
      append(` ${raw.slice(end + 1, cursor)}`, "link");
    } else {
      const size = bold || strong || strike ? 2 : 1;
      segment(raw.slice(match.index + size, cursor - size), bold || strong ? "bold" : strike ? "strike" : "italic");
    }
  }
  segment(raw.slice(cursor));
  return { text, marks };
}

export function wrapProse(text: string, width: number) {
  const lines: string[] = [];
  let line = "", used = 0, gap = "";
  for (const token of text.match(/\s+|\S+/gu) ?? []) {
    if (/^\s/u.test(token)) { gap = token; continue; }
    const size = stringWidth(token);
    if (line && used + stringWidth(gap) + size > width) {
      lines.push(line);
      line = "";
      used = 0;
      gap = "";
    }
    if (size > width) {
      const parts = wrap(token, width).map(({ before }) => before);
      line = parts.pop() ?? "";
      lines.push(...parts);
      used = stringWidth(line);
    } else {
      const prefix = line ? gap : "";
      line += prefix + token;
      used += stringWidth(prefix) + size;
    }
    gap = "";
  }
  lines.push(line);
  return lines;
}

/** Format common Markdown blocks without interpreting HTML or terminal escapes. */
export function answerLines(input: string, width: number) {
  let fence: string | undefined;
  const lines: { text: string; style: Style }[] = [];
  for (const raw of printable(input).split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(raw);
    if (marker && !fence) { fence = marker[1]; continue; }
    if (marker && fence && marker[1].startsWith(fence) && !marker[2].trim()) {
      fence = undefined;
      continue;
    }
    const heading = !fence && /^ {0,3}#{1,6}\s+(.+)$/u.exec(raw);
    const quote = !fence && /^ {0,3}>\s?(.*)$/u.exec(raw);
    const style: Style = fence ? "code" : heading ? "heading" : quote ? "quote" : "prose";
    const bullet = !fence && /^(\s*)[-*+]\s+(.*)$/u.exec(raw);
    const body = heading ? heading[1] : quote ? `│ ${quote[1]}` : bullet ? `${bullet[1]}• ${bullet[2]}` : raw;
    const { text, marks } = fence ? { text: body, marks: [] } : inline(body);
    const wrapped = fence ? wrap(text, width).map(({ before }) => before) : wrapProse(text, width);
    let offset = 0, index = 0;
    for (const part of wrapped) {
      const line: AnswerLine = { text: part, style };
      lines.push(line);
      if (!marks.length) continue;
      // Wrapping drops whitespace between lines, but preserves token contents.
      const start = text.indexOf(part, offset);
      offset = start + part.length;
      let pos = start;
      while (index < marks.length && marks[index].start < offset) {
        const mark = marks[index];
        if (mark.end > pos) {
          const spans = line.spans ??= [];
          if (pos < mark.start) spans.push({ text: text.slice(pos, mark.start) });
          const end = Math.min(offset, mark.end);
          spans.push({ text: text.slice(Math.max(pos, mark.start), end), mark: mark.mark });
          pos = end;
        }
        if (mark.end > offset) break;
        index++;
      }
      if (line.spans && pos < offset) line.spans.push({ text: text.slice(pos, offset) });
    }
  }
  return lines;
}
