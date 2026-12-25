import stringWidth from "string-width";
import { printable, wrap } from "./editor.js";

type Style = "prose" | "heading" | "code";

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
    const style: Style = fence ? "code" : heading ? "heading" : "prose";
    const bullet = !fence && /^(\s*)[-*+]\s+(.*)$/u.exec(raw);
    const text = heading ? heading[1] : bullet ? `${bullet[1]}• ${bullet[2]}` : raw;
    const wrapped = fence ? wrap(text, width).map(({ before }) => before) : wrapProse(text, width);
    for (const part of wrapped) lines.push({ text: part, style });
  }
  return lines;
}
