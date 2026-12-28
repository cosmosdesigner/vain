const supported = /\.(?:[cm]?[jt]sx?)$/i;
const declarations = /^(?:export\s+)?(?:(?:async\s+)?function|class|interface|type|enum|const)\s+([A-Za-z_$][\w$]*)/;

function cleanComment(value) {
  return value.replace(/^\/\*\*?/, "").replace(/\*\/$/, "")
    .split(/\r?\n/).map((line) => line.replace(/^\s*\* ?/, "").trimEnd()).join("\n").trim();
}

globalThis.vainAddon = {
  invoke(name, input, host) {
    if (name !== "vain_docs") return { ok: false, error: "Unknown documentation operation" };
    if (!supported.test(input.path)) return { ok: false, error: "Path must name a supported source file" };
    let file;
    try { file = host.read(input.path); }
    catch { return { ok: false, error: "Source file could not be read" }; }
    const source = file.content;
    const sections = [];
    const lines = source.split(/\r?\n/);
    let pending = "";
    for (let index = 0; index < lines.length; index++) {
      let line = lines[index];
      if (/^\s*\/\*\*/.test(line)) {
        const comment = [line];
        while (index + 1 < lines.length && !/\*\//.test(comment.at(-1))) comment.push(lines[++index]);
        const rawComment = comment.join("\n");
        const close = rawComment.indexOf("*/");
        pending = cleanComment(close < 0 ? rawComment : rawComment.slice(0, close + 2));
        line = close < 0 ? "" : rawComment.slice(close + 2);
        if (!line.trim()) continue;
      }
      const match = line.trim().match(declarations);
      if (match) {
        const declaration = line.trim().replace(/\s*\{\s*$/, "");
        sections.push(`### \`${match[1]}\`\n\n${pending || "_No adjacent documentation comment._"}\n\n\`\`\`\n${declaration}\n\`\`\`\n\n_Source: ${input.path}:${index + 1}_`);
        pending = "";
      } else if (line.trim() && !/^\s*\/\//.test(line)) {
        pending = "";
      }
      if (sections.length >= 40) break;
    }
    const title = input.title || `API reference: ${input.path}`;
    const incomplete = file.truncated ? "\n\n> **Partial source:** Vain's guarded read limit truncated this file. Generate from smaller source files or inspect the remaining lines separately before relying on this draft.\n" : "";
    const markdown = `# ${title}\n\nGenerated from source declarations and adjacent comments. Review before publishing.\n\n${sections.length ? sections.join("\n\n") : "_No supported declarations found in the bounded source scan._"}${incomplete}\n`;
    return { ok: true, filesExamined: 1, declarations: sections.length,
      truncated: file.truncated || sections.length >= 40,
      markdown };
  },
};
