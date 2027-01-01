import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

export const version: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
export function commands(): string[] {
  try {
    const fd = openSync(new URL("../product-index.json", import.meta.url),
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 16384) return [];
      const index = JSON.parse(readFileSync(fd, "utf8"));
      if (index.version === version && Array.isArray(index.commands) &&
          index.commands.every((name: unknown) => typeof name === "string" && /^\/[a-z-]{1,32}$/.test(name))) {
        return index.commands;
      }
    } finally { closeSync(fd); }
  } catch { /* Missing index: do not infer commands from workspace files. */ }
  return [];
}
export const topics = ["identity", "start", "models", "local-models", "model-verification", "auto", "login", "openrouter",
  "commands", "tools", "permissions", "permit", "diagnostics", "limits", "budgets", "architecture", "sdk", "addons",
  "skills", "mcp"] as const;
export type Topic = typeof topics[number];
export type Language = "pt" | "en";
type Section = { id: Topic; aliases: string[]; title: string; pt: string; en: string };
let cache: Map<Topic, Section> | undefined;

function index() {
  if (cache) return cache;
  // Only a fixed package asset, never a path derived from user input or cwd.
  const fd = openSync(new URL("../../manual.json", import.meta.url),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    // pnpm can hard-link package assets from its content store.
    if (!stat.isFile() || stat.size > 65536) throw new Error();
    const data = JSON.parse(readFileSync(fd, "utf8"));
    if (data.version !== version || !Array.isArray(data.topics)) throw new Error();
    const result = new Map<Topic, Section>();
    for (const section of data.topics) {
      if (!topics.includes(section.id) || result.has(section.id) || !Array.isArray(section.aliases) ||
          ![section.title, section.pt, section.en, ...section.aliases].every(
            (s) => typeof s === "string" && s.trim() && Buffer.byteLength(s) <= 1024)) throw new Error();
      result.set(section.id, Object.freeze({ ...section, aliases: Object.freeze(section.aliases) }));
    }
    if (result.size !== topics.length) throw new Error();
    return cache = result;
  } finally { closeSync(fd); }
}

export function section(id: string) {
  if (!topics.includes(id as Topic)) return;
  try { return index().get(id as Topic); } catch { return undefined; }
}

export const normalize = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
  .replace(/[?!.,;:]+/g, " ").trim().replace(/\s+/g, " ");

export function lookup(text: string): Topic | undefined {
  const key = normalize(text);
  if (!key || key.length > 160) return;
  try {
    for (const entry of index().values()) {
      if (entry.aliases.some((s) => normalize(s) === key)) return entry.id;
    }
    const query = key.match(/^(?:manual|help|ajuda|sobre) (.+)$/)?.[1];
    if (!query || query.length < 3) return;
    const entries = [...index().values()];
    const match = entries.find(entry => entry.id === query || normalize(entry.title).split(" · ").includes(query));
    if (match) return match.id;
    const results = entries.filter(entry => [entry.pt, entry.en].some(s => normalize(s).includes(query)));
    if (results.length === 1) return results[0].id;
  } catch { /* Missing manual must not break coding. */ }
}
