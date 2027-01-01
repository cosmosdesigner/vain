import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applySkills, discoverSkills } from "../build/host/skills.js";
import { openDailyApplication } from "../build/host/daily-application.js";

async function folders(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-skills-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const globalDir = join(root, "global"), projectDir = join(root, "project");
  await mkdir(globalDir);
  await mkdir(projectDir);
  return { globalDir, projectDir };
}

const write = (path, body) => writeFile(path, body);

test("discoverSkills reads name.md and name/SKILL.md, ignores invalid ones, project overrides global by name", async (t) => {
  const { globalDir, projectDir } = await folders(t);

  // Flat file with full frontmatter and a dash-form when list.
  await write(join(globalDir, "planner.md"), [
    "---",
    "name: planner",
    "description: Global planning skill",
    "when:",
    "  - planeamento",
    "  - plan",
    "---",
    "",
    "# Instruções",
    "Break the objective into steps.",
    "",
  ].join("\n"));

  // Flat file without frontmatter: name comes from the file name, description from the heading.
  await write(join(globalDir, "no-frontmatter.md"), "# Derived from the heading\nBody instructions here.\n");

  // Folder form: empty name falls back to the folder name; comma-form when; plain-text description.
  await mkdir(join(globalDir, "commits"));
  await write(join(globalDir, "commits", "SKILL.md"), [
    "---",
    "name:",
    "when: commit, mensagem",
    "---",
    "Write commit messages in the Conventional Commits style.",
  ].join("\n"));

  // BOM and CRLF are normalized before parsing.
  await write(join(globalDir, "crlf.md"), "\uFEFF---\r\nname: crlf\r\ndescription: CRLF skill\r\n---\r\nInstructions.\r\n");

  // Global copy overridden by the project below.
  await write(join(globalDir, "review.md"), "---\nname: review\ndescription: Global review copy\n---\nGlobal review instructions.\n");

  // Invalid skills, all ignored: explicit name breaks the pattern (no filename fallback).
  await write(join(globalDir, "bad-name.md"), "---\nname: -invalid name-\n---\nWhatever.\n");
  await write(join(globalDir, "oversized.md"), `---\nname: oversized\n---\n${"x".repeat(8193)}\n`);
  await mkdir(join(globalDir, "empty-body"));
  await write(join(globalDir, "empty-body", "SKILL.md"), "---\nname: empty-body\n---\n   \n");
  await mkdir(join(globalDir, "no-skill-md"));
  await write(join(globalDir, "notes.txt"), "not a skill");

  // Project skills: the review override uses when: with no values.
  await write(join(projectDir, "review.md"), "---\nname: review\ndescription: Project review copy\nwhen:\n---\nProject review instructions.\n");
  await mkdir(join(projectDir, "release"));
  await write(join(projectDir, "release", "SKILL.md"), "---\nname: release\ndescription: Release checklist\n---\nRun the full verification suite.\n");

  const skills = await discoverSkills(globalDir, projectDir);
  assert.deepEqual(skills.map(({ name }) => name), ["commits", "crlf", "no-frontmatter", "planner", "release", "review"],
    "sorted and deduplicated by name");

  const planner = skills.find(({ name }) => name === "planner");
  assert.ok(planner);
  assert.equal(planner.source, "global");
  assert.equal(planner.description, "Global planning skill");
  assert.equal(planner.instructions, "# Instruções\nBreak the objective into steps.");
  assert.deepEqual(planner.when, ["planeamento", "plan"]);

  const noFrontmatter = skills.find(({ name }) => name === "no-frontmatter");
  assert.ok(noFrontmatter);
  assert.equal(noFrontmatter.source, "global");
  assert.equal(noFrontmatter.description, "Derived from the heading", "heading-derived description");

  const commits = skills.find(({ name }) => name === "commits");
  assert.ok(commits);
  assert.equal(commits.source, "global");
  assert.equal(commits.description, "Write commit messages in the Conventional Commits style.");
  assert.deepEqual(commits.when, ["commit", "mensagem"], "comma-form when list");

  const crlf = skills.find(({ name }) => name === "crlf");
  assert.ok(crlf);
  assert.equal(crlf.description, "CRLF skill");
  assert.equal(crlf.instructions, "Instructions.");

  const review = skills.find(({ name }) => name === "review");
  assert.ok(review);
  assert.equal(review.source, "project", "project overrides global for the same name");
  assert.equal(review.description, "Project review copy");
  assert.equal(review.instructions, "Project review instructions.");
  assert.deepEqual(review.when, [], "when with no values stays empty");

  const release = skills.find(({ name }) => name === "release");
  assert.ok(release);
  assert.equal(release.source, "project");
  assert.deepEqual(release.when, [], "when defaults to an empty array");

  assert.deepEqual(await discoverSkills(join(projectDir, "missing"), join(globalDir, "missing")), [],
    "missing folders are not an error");
});

test("applySkills injects only matching skills and leaves unmatched text intact", () => {
  const fixtures = [
    { name: "release", description: "Release helper", instructions: "Run the full verification suite.", when: ["ship it"], source: "project" },
    { name: "review", description: "Review guardrails", instructions: "Inspect diffs before approving.", when: [], source: "global" },
    { name: "keywordless", description: "Empty keyword guard", instructions: "Never matched by an empty keyword.", when: [""], source: "global" },
  ];
  const none = new Set();
  // Active skill: the exact documented template, text first.
  assert.equal(applySkills("Review the patch.", fixtures, new Set(["review"])),
    "Review the patch.\n\n---\n# Skill: review\nReview guardrails\nInspect diffs before approving.");
  // Keyword match is case-insensitive and the section carries the instructions.
  const keyword = applySkills("Please SHIP IT today.", fixtures, none);
  assert.ok(keyword.includes("# Skill: release"));
  assert.ok(keyword.includes("Run the full verification suite."));
  // Name match on the objective text.
  assert.ok(applySkills("Use the release checklist.", fixtures, none).includes("# Skill: release"));
  // A skill matched by activation, keyword and name still appears exactly once.
  const once = applySkills("Ship it via release.", fixtures, new Set(["release"]));
  assert.equal(once.match(/# Skill: release/g)?.length, 1);
  // Multiple matched skills are separated by a blank line.
  assert.ok(applySkills("Proceed.", fixtures, new Set(["release", "review"]))
    .includes("# Skill: release\nRelease helper\nRun the full verification suite.\n\n# Skill: review"));
  // Nothing matches: text is returned unchanged, empty keywords never match.
  assert.equal(applySkills("Nothing to see here.", fixtures, none), "Nothing to see here.");
  assert.equal(applySkills("Any text.", [], none), "Any text.");
});

test("the daily client discovers global and project skills in local mode", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vain-skills-app-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), state = join(root, "state");
  await mkdir(workspace);
  await mkdir(state, { mode: 0o700 });
  await mkdir(join(state, "skills"), { recursive: true });
  await write(join(state, "skills", "planner.md"),
    "---\nname: planner\ndescription: Global planning skill\n---\nBreak the objective into steps.\n");
  await mkdir(join(workspace, ".vain", "skills", "review"), { recursive: true });
  await write(join(workspace, ".vain", "skills", "review", "SKILL.md"),
    "---\nname: review\ndescription: Project review skill\n---\nCheck diffs before approving.\n");
  const { client } = await openDailyApplication(workspace, state);
  t.after(() => client.close());
  const skills = await client.skills();
  assert.equal(skills.length, 2);
  assert.deepEqual(skills.map(({ name }) => name), ["planner", "review"]);
  assert.deepEqual(skills.map(({ source }) => source), ["global", "project"]);
  assert.equal(client.kind, "local");
});
