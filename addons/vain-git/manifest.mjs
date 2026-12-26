// The index and HEAD can contain sensitive blobs even when the sandbox
// prevents reading the corresponding working-tree files.
const exclusions = [".env*", ".npmrc", ".netrc", ".ssh", ".aws", ".gnupg", ".config",
  "id_rsa", "id_ed25519", "*.pem", "*.key", "*.p12", "*.pfx"].flatMap(name => {
    const pattern = `:(exclude,icase,glob)**/${name}`;
    return [pattern, `${pattern}/**`];
  });
const diff = ["--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=all", "--", ...exclusions];
const actions = [
  ["status", "Show working tree status", ["status", "--short", "--branch", "--ignore-submodules=all", "--", ...exclusions]],
  ["diff", "Show unstaged changes", ["diff", ...diff]],
  ["staged", "Show staged changes", ["diff", "--cached", ...diff]],
  ["log", "List ten recent commit subjects", ["log", "-10", "--format=%h %s", "--no-show-signature"]],
  ["branches", "List local branches and mark the active branch", ["branch", "--list", "--no-color"]],
];
const tools = [], commands = [], processes = [];
for (const [name, description, args] of actions) {
  for (const list of [tools, commands]) {
    const contribution = list === tools ? `git_${name}` : name;
    list.push({ name: contribution, description,
      inputSchema: { type: "object", properties: {}, additionalProperties: false } });
    processes.push({ contribution, executable: "/Library/Developer/CommandLineTools/usr/bin/git",
      metadata: ".git", args: ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false",
        "-c", "core.hooksPath=/dev/null", "-c", "color.ui=false", ...args] });
  }
}

export default {
  id: "vain-git", name: "Git · local queries", version: "1.0.0", sdkVersion: 1,
  entry: "entry.js", capabilities: [], contributions: { tools, commands }, services: { processes },
};
