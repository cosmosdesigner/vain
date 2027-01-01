import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export type Skill = {
  name: string;
  description: string;
  instructions: string;
  when: string[];
  source: "global" | "project";
};

const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/** Manual, dependency-free YAML frontmatter parsing: malformed lines are ignored, never fatal. */
function parseFrontmatter(raw: string) {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  let open = 0;
  while (open < lines.length && lines[open].trim() === "") open++;
  const parsed = { name: undefined as string | undefined, description: undefined as string | undefined,
    when: [] as string[], body: text.trim() };
  if (open >= lines.length || lines[open].trim() !== "---") return parsed;
  let close = -1;
  for (let i = open + 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") { close = i; break; }
  }
  // An unterminated block is not frontmatter; the whole file stays the body.
  if (close < 0) return parsed;
  let collectingWhen = false;
  for (const line of lines.slice(open + 1, close)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("-")) {
      // Dash lines extend the most recent `when:`; orphan or invalid items are dropped.
      const item = trimmed.slice(1).trim();
      if (collectingWhen && item.length >= 1 && item.length <= 64 && parsed.when.length < 32) {
        parsed.when.push(item);
      }
      continue;
    }
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue; // Malformed line (no key): ignored.
    const key = trimmed.slice(0, colon).trim();
    const value = trimmed.slice(colon + 1).trim();
    if (key === "name") parsed.name = value || undefined;
    else if (key === "description") parsed.description = value || undefined;
    else if (key === "when") {
      collectingWhen = true;
      parsed.when = value ? value.split(",").map((entry) => entry.trim())
        .filter((entry) => entry.length >= 1 && entry.length <= 64).slice(0, 32) : [];
    }
    // Unknown keys are ignored.
  }
  parsed.body = lines.slice(close + 1).join("\n").trim();
  return parsed;
}

/** Derives the description from the first non-empty body line, stripping a leading heading. */
function deriveDescription(body: string): string | undefined {
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const text = trimmed.startsWith("#") ? trimmed.replace(/^#+\s*/, "").trim() : trimmed;
    if (text) return text.slice(0, 200);
  }
  return undefined;
}

function skillDocument(raw: string, fallbackName: string, source: Skill["source"]): Skill | undefined {
  const parsed = parseFrontmatter(raw);
  const name = parsed.name ?? fallbackName;
  if (!name || !namePattern.test(name)) return undefined;
  if (parsed.body.length < 1 || parsed.body.length > 8192) return undefined;
  const description = (parsed.description ?? deriveDescription(parsed.body))?.slice(0, 200);
  if (!description) return undefined;
  return { name, description, instructions: parsed.body, when: parsed.when, source };
}

async function readSkills(base: string, source: Skill["source"]): Promise<Skill[]> {
  try {
    const entries = await readdir(base);
    const skills: Skill[] = [];
    for (const entry of entries) {
      try {
        const path = join(base, entry);
        const info = await stat(path);
        // A skill is an immediate <name>.md file or a <name>/SKILL.md folder; anything else is ignored.
        if (info.isFile() && entry.endsWith(".md")) {
          const skill = skillDocument(await readFile(path, "utf8"), entry.slice(0, -".md".length), source);
          if (skill) skills.push(skill);
        } else if (info.isDirectory()) {
          const file = join(path, "SKILL.md");
          if (!(await stat(file)).isFile()) continue;
          const skill = skillDocument(await readFile(file, "utf8"), entry, source);
          if (skill) skills.push(skill);
        }
      } catch { /* Unreadable or invalid entries are ignored silently. */ }
    }
    return skills;
  } catch { return []; } // A missing skills folder is normal, not an error.
}

/** Reads <dir>/<name>.md and <dir>/<name>/SKILL.md skills; a project skill overrides a global one by name. */
export async function discoverSkills(globalDir: string, projectDir: string): Promise<Skill[]> {
  const [globalSkills, projectSkills] = await Promise.all([readSkills(globalDir, "global"), readSkills(projectDir, "project")]);
  const byName = new Map<string, Skill>();
  for (const skill of [...globalSkills, ...projectSkills]) byName.set(skill.name, skill);
  return [...byName.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/** Pure injection: appends matched skill instructions to the text sent on the next turn. */
export function applySkills(text: string, skills: readonly Skill[], active: ReadonlySet<string>): string {
  const matched = new Map<string, Skill>();
  const lower = text.toLowerCase();
  for (const skill of skills) {
    if (active.has(skill.name) ||
      skill.when.some((keyword) => keyword !== "" && lower.includes(keyword.toLowerCase())) ||
      lower.includes(skill.name.toLowerCase())) {
      if (!matched.has(skill.name)) matched.set(skill.name, skill);
    }
  }
  if (!matched.size) return text;
  const sections = [...matched.values()].map((skill) =>
    `# Skill: ${skill.name}\n${skill.description}\n${skill.instructions}`);
  return `${text}\n\n---\n${sections.join("\n\n")}`;
}
