import { createHash, randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, realpathSync,
  linkSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CodingTool, ToolResult } from "../core/coding-turn.js";
import { ToolError } from "../core/tool-error.js";
import { prepareCommand, type CommandMode } from "./workspace-command.js";
import { excludedWorkspaceName, stageName, unsafeWindowsComponent } from "./workspace-path-policy.js";
import { hostPlatform, windowsRunnerAvailable } from "./native-platform.js";
import { replaceWindowsWorkspaceFile } from "./workspace-command-windows.js";

const fileLimit = 128 * 1024;
const excerptLimit = 12 * 1024;
const resultLimit = 16 * 1024;
const pathSchema = { type: "string", minLength: 1, maxLength: 1024 };
const textSchema = { type: "string", maxLength: 24000 };
const lineSchema = { type: "integer", minimum: 1, maximum: fileLimit + 1 };
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const fail = (code: string, message: string): never => { throw new ToolError(code, message); };
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
const packageManagers = new Map([
  ["npm", ["package-lock.json", "npm-shrinkwrap.json"]], ["pnpm", ["pnpm-lock.yaml"]],
  ["yarn", ["yarn.lock"]], ["bun", ["bun.lock", "bun.lockb"]],
]);

export class Workspace {
  readonly root: string;
  private readonly rootInfo: import("node:fs").BigIntStats;

  constructor(path: string) {
    this.root = realpathSync.native(resolve(path));
    this.rootInfo = lstatSync(this.root, { bigint: true });
    if (!this.rootInfo.isDirectory()) fail("invalid_workspace", "Workspace must be a directory");
  }

  private async inspectInWorker(name: "read" | "search", args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    signal.throwIfAborted();
    const worker = new Worker(new URL("./workspace-inspection-worker.js", import.meta.url), {
      execArgv: [], env: {}, workerData: { root: this.root, name, args },
    });
    const abort = () => { void worker.terminate().catch(() => undefined); };
    try {
      return await new Promise<ToolResult>((resolve, reject) => {
        worker.once("error", reject);
        worker.once("exit", () => reject(signal.aborted ? signal.reason : new Error("Workspace inspection worker exited")));
        worker.once("message", ({ result, code, message }) => {
          if (signal.aborted) reject(signal.reason);
          else if (result) resolve(result);
          else reject(code ? new ToolError(code, message) : new Error("Workspace inspection failed"));
        });
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
    } finally {
      signal.removeEventListener("abort", abort);
      await worker.terminate();
    }
  }

  locate(path: string, allowMissing = false, recoveringCreate = false): string {
    if (!path.isWellFormed() || isAbsolute(path) || path.includes("\\") || /[\u0000-\u001f]/u.test(path) || /^[A-Za-z]:/.test(path)) {
      fail("outside_workspace", "Expected a workspace-relative path");
    }
    const parts = path.split("/").filter((part) => part !== "." && part !== "");
    let current = this.root;
    const root = lstatSync(current, { bigint: true });
    if (!root.isDirectory() || root.dev !== this.rootInfo.dev || root.ino !== this.rootInfo.ino ||
        realpathSync.native(current) !== current) fail("stale_workspace", "Workspace root changed");
    for (const [index, part] of parts.entries()) {
      if (part === "..") fail("outside_workspace", "Parent traversal is not allowed");
      if (hostPlatform === "win32" && unsafeWindowsComponent(part)) fail("unsafe_path", "Windows path aliases are not allowed");
      if (excludedWorkspaceName(part)) fail("ignored_path", "Ignored or sensitive path");
      current = join(current, part);
      try {
        const info = lstatSync(current);
        if (info.isSymbolicLink() || (info.isFile() && info.nlink !== 1 &&
          !(recoveringCreate && info.nlink === 2 && index === parts.length - 1))) {
          fail("unsafe_path", "Symbolic and hard links are not allowed");
        }
        if (realpathSync.native(current) !== current) fail("unsafe_path", "Workspace path resolved through an alias");
        if (index < parts.length - 1 && !info.isDirectory()) fail("invalid_path", "Parent is not a directory");
      } catch (error) {
        if (codeOf(error) !== "ENOENT") throw error;
        if (allowMissing && index === parts.length - 1) {
          if (realpathSync.native(dirname(current)) !== dirname(current)) fail("unsafe_path", "Workspace parent resolved through an alias");
          return current;
        }
        fail("missing_path", "Workspace path does not exist");
      }
    }
    if (realpathSync.native(current) !== current) fail("unsafe_path", "Workspace path resolved through an alias");
    return current;
  }

  private text(path: string, links = 1) {
    // O_NONBLOCK prevents a swapped FIFO from indefinitely blocking the turn.
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile() || before.nlink !== BigInt(links)) fail("not_regular_file", "Unexpected workspace file type or link count");
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (opened.dev !== before.dev || opened.ino !== before.ino || realpathSync.native(path) !== path) {
        fail("unsafe_path", "Workspace file changed while opening");
      }
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== links) fail("not_regular_file", "Unexpected workspace file type or link count");
      if (info.size > fileLimit) fail("file_too_large", `File exceeds ${fileLimit} bytes`);
      const buffer = Buffer.alloc(fileLimit + 1);
      let size = 0;
      while (size < buffer.length) {
        const n = readSync(fd, buffer, size, buffer.length - size, null);
        if (n === 0) break;
        size += n;
      }
      if (size > fileLimit) fail("file_too_large", `File exceeds ${fileLimit} bytes`);
      const bytes = buffer.subarray(0, size);
      try {
        if (bytes.includes(0)) throw new Error();
        return { content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), hash: hash(bytes), mode: info.mode & 0o777 };
      } catch { return fail("binary_file", "File is not UTF-8 text"); }
    } finally { closeSync(fd); }
  }

  read(path: string, startLine = 1, endLine = startLine + 199) {
    if (endLine < startLine) fail("invalid_range", "endLine must not precede startLine");
    const file = this.text(this.locate(path));
    const lines = file.content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    if (startLine > Math.max(1, lines.length)) fail("invalid_range", "startLine is beyond end of file");
    let content = "", end = startLine - 1;
    for (const line of lines.slice(startLine - 1, endLine)) {
      if (Buffer.byteLength(content) + Buffer.byteLength(line) > excerptLimit) break;
      content += line;
      end++;
    }
    if (!content && lines.length >= startLine) {
      // Do not return an excerpt that could be mistaken for a full preimage line.
      fail("line_too_large", `Requested first line exceeds ${excerptLimit} bytes`);
    }
    return { ok: true, path, hash: file.hash, startLine, endLine: end, totalLines: lines.length,
      truncated: end < Math.min(endLine, lines.length) || end < lines.length, content };
  }

  fileTarget(path: string) {
    const filename = this.locate(path);
    if (!lstatSync(filename).isFile()) fail("not_regular_file", "Expected a regular workspace file.");
    return filename;
  }

  scriptTarget(path: string) {
    const directory = this.locate(path);
    if (!lstatSync(directory).isDirectory()) fail("invalid_cwd", "Script cwd is not a directory.");
    const cwd = relative(this.root, directory).split(sep).join("/") || ".";
    const manifest = cwd === "." ? "package.json" : `${cwd}/package.json`;
    return { cwd, manifest, filename: this.fileTarget(manifest) };
  }

  scripts(path: string) {
    const { cwd, manifest, filename } = this.scriptTarget(path);
    let data: { scripts?: unknown; packageManager?: unknown };
    try { data = JSON.parse(this.text(filename).content); }
    catch (error) {
      if (error instanceof ToolError) throw error;
      return fail("script_manifest_invalid", "Could not read a valid package.json.");
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) fail("script_manifest_invalid", "Expected a package.json object.");
    const declared = typeof data.packageManager === "string" ? /^([a-z]+)@.+$/u.exec(data.packageManager)?.[1] : undefined;
    // Infer only from metadata in this package directory. Never run a package manager on discovery.
    const matches = data.packageManager === undefined ? [...packageManagers].filter(([, locks]) =>
      locks.some(lock => {
        try { this.fileTarget(cwd === "." ? lock : `${cwd}/${lock}`); return true; }
        catch (error) { if (error instanceof ToolError) return false; throw error; }
      })).map(([manager]) => manager) : [];
    const manager = typeof declared === "string" && packageManagers.has(declared) ? declared :
      matches.length === 1 ? matches[0] : undefined;
    const names = Object.entries(data.scripts && typeof data.scripts === "object" && !Array.isArray(data.scripts)
      ? data.scripts : {}).filter(([name, body]) => /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/u.test(name) && typeof body === "string")
      .map(([name]) => name).sort();
    return { ok: true, cwd, manifest, manager, scripts: names.slice(0, 40).map(name => ({
      name, ...(manager && { command: manager, args: ["run", name], cwd }),
    })), truncated: names.length > 40 };
  }

  fingerprint(path: string, allowed: (filename: string) => boolean): string | undefined {
    try {
      const filename = this.locate(path);
      if (!allowed(filename)) return;
      const { hash, mode } = this.text(filename);
      return `${hash}:${mode}`;
    } catch { /* Missing, unsafe or unsupported inputs cannot certify a check. */ }
  }

  search(path: string, query?: string) {
    const entries: Array<{ path: string; line?: number; text?: string }> = [];
    let visited = 0, skipped = 0, bytes = 0, truncated = false;
    const add = (entry: typeof entries[number]) => {
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (entries.length >= 100 || bytes > resultLimit) { truncated = true; return; }
      entries.push(entry);
    };
    const walk = (filename: string, depth: number) => {
      if (truncated || ++visited > 1000 || depth > 24) { truncated = true; return; }
      const info = lstatSync(filename);
      if (info.isSymbolicLink() || realpathSync.native(filename) !== filename) { skipped++; return; }
      if (info.isDirectory()) {
        const dir = opendirSync(filename);
        try {
          for (let entry; !truncated && (entry = dir.readSync());) {
            if (excludedWorkspaceName(entry.name) || (hostPlatform === "win32" && unsafeWindowsComponent(entry.name))) {
              skipped++;
              if (++visited > 1000) truncated = true;
              continue;
            }
            walk(join(filename, entry.name), depth + 1);
          }
        } finally { dir.closeSync(); }
      } else if (info.isFile() && info.nlink === 1) {
        const display = relative(this.root, filename).split(sep).join("/");
        if (query === undefined) { add({ path: display }); return; }
        try {
          const lines = this.text(filename).content.split(/\r?\n/);
          for (let i = 0; i < lines.length && !truncated; i++) {
            if (lines[i].includes(query)) add({ path: display, line: i + 1, text: lines[i].slice(0, 400) });
          }
        } catch (error) {
          if (!(error instanceof ToolError) && !["EACCES", "ENOENT", "ELOOP"].includes(codeOf(error) ?? "")) throw error;
          skipped++;
        }
      } else skipped++;
    };
    walk(this.locate(path), 0);
    return { ok: true, entries, skipped, truncated,
      exclusions: "VCS metadata, node_modules, common credential paths, links; text search skips oversized and binary files" };
  }

  mkdir(path: string) {
    const target = this.locate(path, true);
    let existing: ReturnType<typeof lstatSync> | undefined;
    try { existing = lstatSync(target); }
    catch (error) { if (codeOf(error) !== "ENOENT") throw error; }
    if (existing && !existing.isDirectory()) fail("invalid_path", "A file already exists at this path");
    if (existing) return { ok: true, path, created: false, changed: false, verified: true };
    mkdirSync(target);
    let verified = false;
    try { verified = lstatSync(target).isDirectory(); }
    catch (error) { if (codeOf(error) !== "ENOENT") throw error; }
    if (!verified) fail("missing_path", "Created directory could not be verified");
    return { ok: true, path, created: true, changed: true, verified: true };
  }

  private planPatch(path: string, expectedHash: string | null, oldText: string, newText: string) {
    const filename = this.locate(path, true);
    let before: ReturnType<Workspace["text"]> | undefined;
    if (expectedHash === null) {
      // A create must not read the existing content: a binary or too-large
      // file is still a stale target and must never be read or overwritten.
      try { lstatSync(filename); fail("stale_file", "File changed; read it again before editing"); }
      catch (error) { if (codeOf(error) !== "ENOENT") throw error; }
    } else {
      try { before = this.text(filename); }
      catch (error) { if (codeOf(error) !== "ENOENT") throw error; }
      if ((before?.hash ?? null) !== expectedHash) fail("stale_file", "File changed; read it again before editing");
    }
    const crlf = before?.content.includes("\r\n") && !before.content.replaceAll("\r\n", "").includes("\n");
    if (crlf) {
      oldText = oldText.replace(/\r?\n/g, "\r\n");
      newText = newText.replace(/\r?\n/g, "\r\n");
    }
    let index = 0;
    if (before) {
      if (oldText) {
        index = before.content.indexOf(oldText);
        if (index < 0 || before.content.indexOf(oldText, index + 1) >= 0) fail("ambiguous_preimage", "Preimage must occur exactly once");
      } else if (before.content) {
        fail("invalid_preimage", "An empty preimage is only allowed for a new or empty file");
      }
      if (index === 0 && oldText.startsWith("\uFEFF") && !newText.startsWith("\uFEFF")) newText = "\uFEFF" + newText;
    } else if (oldText) fail("invalid_preimage", "Creation requires empty oldText");
    const prefix = before?.content.slice(0, index) ?? "";
    const bytes = Buffer.from(prefix + newText + (before?.content.slice(index + oldText.length) ?? ""));
    if (bytes.length > fileLimit) fail("file_too_large", `Result exceeds ${fileLimit} bytes`);
    if (bytes.includes(0) || Buffer.from(newText).toString() !== newText) fail("binary_file", "Replacement must be valid UTF-8 text");
    const afterHash = hash(bytes);
    const result = { ok: true, path, created: !before, changed: afterHash !== expectedHash, beforeHash: expectedHash, afterHash,
      diff: { startLine: prefix.split("\n").length, offset: index, before: oldText, after: newText } };
    const stage = `.vain-patch-${randomUUID()}`;
    return { filename, bytes, mode: before?.mode, stage, result };
  }

  private applyPatch(path: string, plan: ReturnType<Workspace["planPatch"]>) {
    const { filename, bytes, mode, stage, result } = plan;
    if (!result.changed) return result;
    if (hostPlatform === "win32" && !result.created && !windowsRunnerAvailable()) {
      fail("write_unavailable", "The Windows native helper is required to preserve the file ACL during replacement.");
    }
    const temporary = join(dirname(filename), stage);
    const fd = openSync(temporary, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, bytes);
        if (hostPlatform !== "win32") fchmodSync(fd, mode ?? (0o644 & ~process.umask()));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      if (this.locate(path, true) !== filename) fail("stale_file", "Workspace path changed while preparing edit");
      if (!result.created) {
        try {
          const current = this.text(filename);
          if (current.hash !== result.beforeHash || current.mode !== mode) fail("stale_file", "File changed while preparing edit");
        } catch (error) {
          if (codeOf(error) === "ENOENT") fail("stale_file", "File disappeared while preparing edit");
          throw error;
        }
        if (hostPlatform === "win32") {
          if (!replaceWindowsWorkspaceFile(filename, temporary)) {
            return { ok: false, path, code: "patch_outcome_unknown",
              message: "Windows could not confirm replacement with the existing ACL. Inspect the file before any further edit." };
          }
        } else renameSync(temporary, filename);
      } else {
        // Atomic create-if-absent: do not replace a concurrent user's new file.
        try { linkSync(temporary, filename); }
        catch (error) {
          if (codeOf(error) === "EEXIST") fail("stale_file", "File appeared while preparing creation");
          throw error;
        }
      }
    } finally {
      try { unlinkSync(temporary); }
      catch (error) { if (codeOf(error) !== "ENOENT") throw error; }
    }
    // Verify the visible file, not just the temporary bytes. Never replay a
    // write if the target was replaced or became unsafe after publication.
    try {
      if (this.text(this.locate(path)).hash === result.afterHash) return { ...result, verified: true };
    } catch { /* Publication already happened; its outcome is uncertain. */ }
    return { ok: false, path, code: "patch_outcome_unknown",
      message: "Could not verify the published file. Inspect it before any further edit; do not repeat the write." };
  }

  reconcilePatch(target: Record<string, unknown>, intent?: Record<string, unknown>) {
    const plan = intent?.patch as ReturnType<Workspace["planPatch"]>["result"] | undefined;
    const stage = intent?.stage;
    if (!plan || typeof stage !== "string" || !stageName.test(stage) || plan.path !== target.path) {
      return { ...target, ok: false, code: "patch_outcome_unknown", message: "No recorded after-hash. Read the file; the patch was not replayed." };
    }
    let currentHash: string | null = null;
    try {
      const filename = this.locate(plan.path, true, plan.created);
      let info: ReturnType<typeof lstatSync> | undefined;
      try { info = lstatSync(filename); }
      catch (error) { if (codeOf(error) !== "ENOENT") throw error; }
      if (info?.nlink === 2 && plan.created) {
        // A crash between link and unlink left the create visible with two names.
        // Only remove the staging link when it is this operation's identical inode and bytes.
        const temporary = join(dirname(filename), stage);
        const staged = lstatSync(temporary);
        if (!staged.isFile() || staged.dev !== info.dev || staged.ino !== info.ino ||
          this.text(filename, 2).hash !== plan.afterHash) throw new Error("Cannot verify staging link");
        unlinkSync(temporary);
      }
      if (info) currentHash = this.text(filename).hash;
    } catch {
      return { ...target, ok: false, code: "patch_outcome_unknown", message: "File could not be inspected safely; no patch was replayed." };
    }
    if (currentHash === plan.afterHash) return { ...plan, reconciled: true, verified: true };
    return { ...target, ok: false, beforeHash: plan.beforeHash, afterHash: plan.afterHash, currentHash,
      code: currentHash === plan.beforeHash ? "patch_not_applied" : "patch_conflict",
      message: "No patch was replayed. Read the current file before editing." };
  }

  tools(commandMode: CommandMode): readonly CodingTool[] {
    const schema = (properties: Record<string, unknown>, required: string[]) =>
      ({ type: "object", properties, required, additionalProperties: false });
    return [
      {
        parallelInspection: true,
        definition: { name: "read", description: "Read UTF-8 lines and full-file hash. Use search to find paths.",
          capabilityType: "read", inputSchema: schema({ path: pathSchema, startLine: lineSchema, endLine: lineSchema }, ["path"]) },
        prepare: (input) => {
          const { path, startLine, endLine } = input as { path: string; startLine?: number; endLine?: number };
          return { request: { capabilityType: "read", pathPattern: this.locate(path) }, target: { path },
             execute: async () => this.read(path, startLine, endLine),
             executeParallel: (signal) => this.inspectInWorker("read", { path, startLine, endLine }, signal) };
        },
      },
      {
        parallelInspection: true,
         definition: { name: "search", description: 'List files with {}, find literal text with {"query":"example"}, or discover package scripts without executing them with {"scripts":true,"path":"package-directory"}. Defaults to workspace root.',
           capabilityType: "search", inputSchema: schema({ path: pathSchema, query: { type: "string", minLength: 1, maxLength: 256 },
             scripts: { type: "boolean" } }, []) },
         prepare: (input) => {
           const { path = ".", query, scripts } = input as { path?: string; query?: string; scripts?: boolean };
           if (scripts) {
             if (query !== undefined) fail("invalid_arguments", "Use either script discovery or a text query.");
             const { cwd, manifest, filename } = this.scriptTarget(path);
             return { request: { capabilityType: "read", pathPattern: filename }, target: { path: manifest, cwd },
               execute: async () => this.scripts(cwd) };
           }
          return { request: { capabilityType: "search", pathPattern: this.locate(path) }, target: { path },
             execute: async () => this.search(path, query),
             executeParallel: (signal) => this.inspectInWorker("search", { path, query }, signal) };
        },
      },
      {
        definition: { name: "patch", description: "Replace unique oldText with newText using expectedHash from read. Use write for a new file. Hash verification checks bytes only.",
          capabilityType: "write", inputSchema: schema({ path: pathSchema, expectedHash: { anyOf: [{ type: "string", pattern: "^[0-9a-f]{64}$" }, { type: "null" }] }, oldText: textSchema, newText: textSchema },
            ["path", "expectedHash", "oldText", "newText"]) },
        prepare: (input) => {
          const { path, expectedHash, oldText, newText } = input as { path: string; expectedHash: string | null; oldText: string; newText: string };
          let plan: ReturnType<Workspace["planPatch"]>;
          return { request: { capabilityType: "write", pathPattern: this.locate(path, true) }, target: { path },
            plan: () => {
              plan = this.planPatch(path, expectedHash, oldText, newText);
              return { patch: plan.result, stage: plan.stage };
            },
            execute: async () => this.applyPatch(path, plan) };
        },
      },
      {
        definition: { name: "write", description: "Create a new UTF-8 file atomically. Fails if it exists; use patch to edit.",
          capabilityType: "write", inputSchema: schema({ path: pathSchema, content: textSchema }, ["path", "content"]) },
        prepare: (input) => {
          const { path, content } = input as { path: string; content: string };
          let plan: ReturnType<Workspace["planPatch"]>;
          return { request: { capabilityType: "write", pathPattern: this.locate(path, true) }, target: { path },
            plan: () => {
              plan = this.planPatch(path, null, "", content);
              return { patch: plan.result, stage: plan.stage };
            },
            execute: async () => this.applyPatch(path, plan) };
        },
      },
      {
        definition: { name: "mkdir", description: "Create one directory; parent must exist. An existing directory succeeds unchanged.",
          capabilityType: "write", inputSchema: schema({ path: pathSchema }, ["path"]) },
        prepare: (input) => {
          const { path } = input as { path: string };
          return { request: { capabilityType: "write", pathPattern: this.locate(path, true) }, target: { path },
            execute: async () => this.mkdir(path) };
        },
      },
      {
        definition: { name: "run", description: 'Run an executable with literal args, no shell: {"command":"node","args":["--test"],"cwd":"."}. Prefer file tools.',
          capabilityType: "run", inputSchema: schema({
            command: { type: "string", minLength: 1, maxLength: 128, pattern: "^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$" },
            args: { type: "array", maxItems: 32, items: { type: "string", maxLength: 1024, pattern: "^[^\\u0000]*$" } },
            cwd: pathSchema,
          }, ["command", "args"]) },
        prepare: (input) => prepareCommand(this, commandMode, input as { command: string; args: string[]; cwd?: string }),
      },
    ];
  }
}
