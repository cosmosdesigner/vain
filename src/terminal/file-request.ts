/** Recognize a single, explicit file display request, not instructions about its content. */
export function fileRequest(instruction: string): { path: string; startLine: number } | undefined {
  const text = instruction.trim();
  if (/[\r\n]/u.test(text)) return;
  const display = /^(?:mostra(?:-me)?|(?:podes|pode|podias) mostrar(?:-me)?|quero ver|(?:(?:can|could) you )?show(?: me)?)\s+(.+)$/iu.exec(text);
  if (!display) return;
  let rest = display[1].replace(/[.?!]$/u, "").replace(/,?\s+(?:por favor|please)$/iu, "").trim();
  rest = rest.replace(/\s+(?:na conversa|aqui|num bloco de c[oó]digo|in the chat|in a code block)$/iu, "");
  const range = /\s+(?:a partir da linha|from line)\s+([0-9]+)$/iu.exec(rest);
  if (range) rest = rest.slice(0, range.index);
  const qualifier = /^(?:(?:o\s+)?(?:conte[uú]do|c[oó]digo|texto|html)\s+(?:do(?:\s+ficheiro)?|de)\s+|(?:the\s+)?(?:contents?|code|text|source)\s+of\s+(?:(?:the\s+)?file\s+)?|(?:(?:o|the)\s+)?(?:ficheiro|file)\s+)/iu.exec(rest);
  const name = qualifier ? rest.slice(qualifier[0].length) : rest.replace(/^(?:o|the)\s+/iu, "");
  const quoted = /^(?:`([^`]+)`|'([^']+)')$/u.exec(name);
  let path: unknown = quoted?.[1] ?? quoted?.[2];
  if (!path && name.startsWith('"')) {
    try { path = JSON.parse(name); } catch { return; }
  }
  const recognizable = /[./\\]/u.test(name) || /^(?:Makefile|Dockerfile|README|LICENSE)$/u.test(name);
  if (!path && recognizable && /^[\p{L}\p{N}_.:/\\-]+$/u.test(name)) path = name;
  if (typeof path !== "string" || !path.trim() || /^[a-z][a-z0-9+.-]*:\/\//iu.test(path)) return;
  return { path, startLine: range ? Number(range[1]) : 1 };
}
