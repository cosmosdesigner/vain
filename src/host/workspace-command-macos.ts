import { lstatSync, realpathSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { macSandbox } from "./native-platform.js";
import { sandboxSecrets, sandboxSensitivePath } from "./workspace-path-policy.js";

export function macCommandPath() {
  return [...new Set([dirname(realpathSync(process.execPath)), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"])];
}

function macPolicy(root: string) {
  // Default deny, no network/mach services, no ordinary file writes. Runtime
  // reads are limited to system libraries and selected toolchain directories.
  const runtime = dirname(realpathSync(process.execPath));
  const nodeModules = join(dirname(runtime), "lib", "node_modules");
  const directories = [...new Set([root, runtime, nodeModules, "/usr/bin", "/bin", "/usr/lib",
    "/System/Library", "/Library/Apple/usr/lib", "/usr/share"])];
  return `(version 1)
(deny default)
(allow process-fork process-exec)
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read* file-map-executable ${directories.map((path) => `(subpath ${JSON.stringify(path)})`).join(" ")}
  (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))
; libignition needs to open the root directory for dyld startup (not its subtree).
(allow file-read* (literal "/"))
(allow file-write-data (literal "/dev/null"))
(deny file-read-data file-map-executable (regex #"${sandboxSensitivePath}"))
(deny network*)`;
}

// A distinct, opt-in sandbox for one approved executable.
function addonPolicy(root: string, executable: string, metadata?: string, node?: string) {
  const nodeProcessRules = node ? `(allow process-fork)\n(allow process-exec (literal ${JSON.stringify(node)}))` : "";
  const nodeFileRules = node ? `(literal ${JSON.stringify(node)})` : "";
  const allowed = metadata ? `(require-not (subpath ${JSON.stringify(join(root, metadata))}))` : "";
  const excluded = `(regex #"${sandboxSensitivePath}")`;
  return `(version 1)
(deny default)
${nodeProcessRules}
(allow process-exec (literal ${JSON.stringify(executable)}))
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read* (subpath ${JSON.stringify(root)}) (literal "/") (literal "/dev/null") (literal "/dev/urandom")
  (subpath "/usr/lib") (subpath "/usr/share") (subpath "/System/Library")
  (subpath "/Library/Developer/CommandLineTools/usr") ${nodeFileRules} (literal ${JSON.stringify(executable)}))
(allow file-map-executable (literal ${JSON.stringify(executable)}) ${node ? `(literal ${JSON.stringify(node)})` : ""}
  (subpath "/usr/lib")
  (subpath "/System/Library") (subpath "/Library/Developer/CommandLineTools/usr/lib"))
(allow file-write-data (literal "/dev/null"))
(deny file-read-data (regex #"${sandboxSecrets}") ${allowed ? `(require-all ${excluded} ${allowed})` : excluded})
(deny network*)`;
}

export function macRestrictedLaunch(root: string, command: string, args: string[], env: NodeJS.ProcessEnv,
  addon?: { metadata?: string }) {
  let policy: string;
  if (addon) {
    if (realpathSync(command) !== command || lstatSync(command).uid !== 0) return;
    const node = command === "/usr/bin/env" && args.length === 2 && args[0] === "node" && args[1] === "--test"
      ? realpathSync(process.execPath) : undefined;
    env.PATH = node ? [...new Set([dirname(node), "/usr/bin", "/bin"])].join(delimiter) : "/usr/bin:/bin";
    policy = addonPolicy(root, command, addon.metadata, node);
  } else policy = macPolicy(root);
  return { executable: macSandbox, argv: ["-p", policy, command, ...args] };
}
