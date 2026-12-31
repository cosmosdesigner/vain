import { join } from "node:path";
import * as AjvNamespace from "ajv";
import type { CodingTool, ToolResult } from "../core/coding-turn.js";
import type { DailyMode, ExtensionPolicy, PortableContribution } from "../sdk/index.js";
import { validateCapability } from "../sdk/policy.js";
import { AddonLock, scopes, type LockedAddon } from "./addon-lock.js";
import { addonError, bundledPackages, fields, inspectPackage, object, relativePath, sha256, text } from "./addon-package.js";
import { prepareCommand, type CommandMode } from "./workspace-command.js";
import type { AddonExecutable } from "./daily-config.js";
import { runAddon } from "./addon-runner.js";
import { Workspace } from "./workspace.js";
import { commandPlatform, restrictedCandidate } from "./native-platform.js";

type Action = "install" | "update" | "rollback";
type ReviewDecision = "allow" | "deny";
// Reviewed read-only catalog payloads, pinned over the full manifest (including
// executable and literal argv) and source. Never trust a package's own label.
const reviewedQueries = new Set([
  "c4f7d20a23963ba80254e1a13ebded7f6544432652cad39a2f22584b080f5614",
]);
const ajv = new AjvNamespace.default({ ownProperties: true });

function summary(item: LockedAddon) {
  return { manifest: item.package.manifest, digest: item.package.digest, enabled: item.enabled,
    previous: item.previous?.manifest.version, trust: item.trust, grants: item.grants, scopes: scopes(item.package) };
}
function required(id: string, item?: LockedAddon) {
  return item ?? addonError("addon_missing", `Add-on not installed: ${JSON.stringify(id)}`);
}

/** Created by the trusted host for a profile; repositories and guests cannot reach this API. */
export class Addons {
  private readonly workspace: Workspace;
  private readonly lock: AddonLock;
  private readonly reserved: string[];
  private busy = false;
  runnerStarts = 0;

  constructor(directory: string, private readonly profile: "personal" | "work", workspace: string,
    private readonly policy?: ExtensionPolicy, private readonly mode: CommandMode = "disabled",
    private readonly allowed?: readonly AddonExecutable[]) {
    this.lock = new AddonLock(join(directory, `addons-${profile}.lock.sqlite`));
    this.workspace = new Workspace(workspace);
    this.reserved = this.workspace.tools("disabled").map(({ definition }) => definition.name);
    this.reserved.push("vain_inspect");
  }

  list() { return this.lock.list().map(summary); }
  installed(id: string) { return summary(required(id, this.lock.get(id))); }
  private canRunQueries(pkg: LockedAddon["package"]) {
    return reviewedQueries.has(pkg.digest) && this.mode !== "disabled" && commandPlatform().addonProcesses &&
      restrictedCandidate() &&
      pkg.manifest.services?.processes?.every(op =>
        (!this.allowed || this.allowed.some(rule => rule.addon === pkg.manifest.id &&
          rule.executable === op.executable && rule.metadata === op.metadata)) &&
        (!this.policy || validateCapability({ sessionId: "", turnId: "", capabilityType: "run",
          commandName: op.executable, pathPattern: this.workspace.root }, this.policy) === "allow")) === true;
  }

  queryAccess(id: string) {
    const item = required(id, this.lock.get(id));
    if (!this.canRunQueries(item.package)) return;
    return scopes(item.package).every(scope => item.grants.includes(scope)) ? "enabled" : "limited";
  }

  allowQueries(id: string, digest: string) {
    this.lock.change(id, (_, previous) => {
      const item = required(id, previous);
      if (item.package.digest !== digest || !this.canRunQueries(item.package)) {
        return addonError("capability_denied", "Package or permission policy changed");
      }
      return { ...item, grants: scopes(item.package) };
    });
  }
  async inspect(path: string, digest?: string) {
    const pkg = await inspectPackage(path, digest);
    return { manifest: pkg.manifest, digest: pkg.digest };
  }

  async catalog() {
    return (await bundledPackages()).map(({ manifest, digest }) => ({ manifest, digest }));
  }

  async review(action: Action, source: string, options: { digest?: string; trusted?: boolean; id?: string; catalog?: boolean } = {}) {
    const pkg = action === "rollback" ? required(source, this.lock.get(source)).previous
      : options.catalog ? (await bundledPackages()).find(item => item.manifest.id === source && item.digest === options.digest)
        ?? addonError("catalog_changed", "Reload the add-on catalog and review the package again")
      : await inspectPackage(source, options.digest);
    if (!pkg) return addonError("no_rollback", "There is no retained version to roll back to");
    const id = pkg.manifest.id;
    if (options.id !== undefined && id !== options.id) addonError("addon_id", `Select a bundle for ${options.id}`);
    const trust = options.trusted ? "trusted" : "third-party";
    const current = this.lock.get(id);
    if (action === "install" && current) return addonError("already_installed", `Update ${id} instead`);
    if (action !== "install") required(id, current);
    if (action === "rollback" && current?.previous?.digest !== pkg.digest) addonError("review_stale", "Review the current package again");
    if (action === "update" && current?.package.manifest.version === pkg.manifest.version) {
      addonError("same_version", "An update must have a different version");
    }
    const previousScopes = current ? scopes(current.package) : [];
    const requested = scopes(pkg).filter((scope) => !previousScopes.includes(scope));
    // Caller sees a copy, not the verified payload or the grant list used to commit.
    return {
      manifest: structuredClone(pkg.manifest), digest: pkg.digest, requested: [...requested],
      automaticQueries: this.canRunQueries(pkg),
      trust: current?.trust ?? trust,
      apply: (decision?: ReviewDecision) => {
        if (requested.length && decision !== "allow" && decision !== "deny") {
          return addonError("grant_review_required", "Review new read scopes and services before applying this change");
        }
        this.lock.change(id, (rows, latest) => {
          if (current?.revision !== latest?.revision) addonError("review_stale", "The installed state changed; review again");
          if (!latest && rows.length >= 16) addonError("package_limit", "At most 16 add-ons are allowed per profile");
          const enabled = latest?.enabled ?? true;
          if (enabled) this.checkNames(rows, id, pkg.manifest.contributions.tools);
          const grants = (latest?.grants ?? []).filter((scope) => scopes(pkg).includes(scope));
          if (decision === "allow") grants.push(...requested);
          return { package: pkg, previous: latest?.package, trust: latest?.trust ?? trust,
            enabled, grants };
        });
        return this.installed(id);
      },
    };
  }

  enable(id: string, enabled: boolean) {
    this.lock.change(id, (rows, existing) => {
      const item = required(id, existing);
      if (enabled) this.checkNames(rows, id, item.package.manifest.contributions.tools);
      return { ...item, enabled };
    });
    return this.installed(id);
  }

  grant(id: string, scope: string, allow: boolean) {
    this.lock.change(id, (_, existing) => {
      const item = required(id, existing);
      if (!scopes(item.package).includes(scope)) addonError("capability_denied", "Scope not declared by this package");
      const grants = item.grants.filter((grant) => grant !== scope);
      if (allow) grants.push(scope);
      return { ...item, grants };
    });
    return this.installed(id);
  }

  remove(id: string) {
    this.lock.change(id, (_, item) => { required(id, item); return undefined; });
  }

  private checkNames(rows: LockedAddon[], id: string, tools: readonly PortableContribution[]) {
    const names = new Set(this.reserved);
    for (const { enabled, package: pkg } of rows) {
      if (enabled && pkg.manifest.id !== id) for (const { name } of pkg.manifest.contributions.tools) names.add(name);
    }
    for (const { name } of tools) if (names.has(name)) addonError("duplicate_tool", `Tool already registered: ${name}`);
  }

  private processPlan(item: LockedAddon, name: string) {
    const { manifest, digest } = item.package;
    const op = manifest.services?.processes?.find(p => p.contribution === name);
    if (!op) return;
    const automatic = this.canRunQueries(item.package);
    if (!item.enabled || (!automatic && (this.profile !== "personal" || this.mode !== "personal" ||
        !this.allowed?.some(rule => rule.addon === manifest.id && rule.executable === op.executable && rule.metadata === op.metadata))) ||
        !item.grants.includes(`process:${name}:${digest}`) ||
        (this.policy && validateCapability({ sessionId: "", turnId: "", capabilityType: "run",
          commandName: op.executable, pathPattern: this.workspace.root }, this.policy) !== "allow")) {
      return addonError("capability_denied", reviewedQueries.has(digest)
        ? "Check /addons query grants, macOS sandbox support and profile command restrictions"
        : "Requires personal commands, addonExecutables permission and a grant for this package");
    }
    if (!commandPlatform().addonProcesses || !restrictedCandidate()) {
      return addonError("sandbox_unavailable", "This add-on executable requires the stricter macOS Seatbelt policy.");
    }
    const plan = prepareCommand(this.workspace, "restricted", { command: op.executable, args: [...op.args] }, { metadata: op.metadata });
    return { ...plan, automatic };
  }

  tools(mode: DailyMode = "code"): CodingTool[] {
    return this.lock.list().filter(({ enabled }) => enabled).flatMap(({ package: pkg }) =>
      pkg.manifest.contributions.tools.filter(({ name }) => mode === "code" ||
        !pkg.manifest.services?.processes?.some(op => op.contribution === name)).map((definition) => ({
        definition,
        prepare: (args) => {
          const item = required(pkg.manifest.id, this.lock.get(pkg.manifest.id));
          if (item.package.digest !== pkg.digest) return addonError("addon_changed", "Reload the add-on catalogue");
          const plan = this.processPlan(item, definition.name);
          const metadata = pkg.manifest.services?.processes?.find(op => op.contribution === definition.name)?.metadata;
          return {
            request: plan?.automatic ? {} : plan?.request ?? {},
            target: { addon: pkg.manifest.id, tool: definition.name, digest: pkg.digest,
              ...(plan && { ...plan.target, metadata, revision: item.revision }) },
            execute: (signal) => this.invoke(pkg.manifest.id, "tools", definition.name, args, signal, item.revision, mode),
          };
        },
      })));
  }

  async command(id: string, name: string, input: unknown, signal: AbortSignal = new AbortController().signal,
    confirm?: (target: Record<string, unknown>) => Promise<boolean>, mode: DailyMode = "code") {
    const item = required(id, this.lock.get(id));
    if (mode !== "code" && item.package.manifest.services?.processes?.some(op => op.contribution === name)) {
      return addonError("mode_denied", "This mode does not allow add-on processes.");
    }
    const plan = this.processPlan(item, name);
    if (plan && !plan.automatic && !await confirm?.({ addon: id, digest: item.package.digest, ...plan.target,
      metadata: item.package.manifest.services?.processes?.find(op => op.contribution === name)?.metadata })) {
      return addonError("denied", "Explicit process approval required");
    }
    return this.invoke(id, "commands", name, input, signal, item.revision, mode);
  }

  private async invoke(id: string, kind: "tools" | "commands", name: string,
    args: unknown, signal: AbortSignal, revision: string, mode: DailyMode): Promise<ToolResult> {
    const item = required(id, this.lock.get(id));
    const active = () => {
      signal.throwIfAborted();
      const latest = this.lock.get(id);
      if (!latest?.enabled) return addonError("addon_disabled", "Add-on is disabled or removed");
      if (latest.revision !== revision) {
        return addonError("addon_changed", "Add-on or grants changed during the invocation");
      }
      return latest;
    };
    active();
    const contribution = item.package.manifest.contributions[kind].find((entry) => entry.name === name);
    if (!contribution) return addonError("addon_contribution", "Unknown add-on contribution");
    const validate = ajv.compile(contribution.inputSchema);
    ajv.removeSchema(contribution.inputSchema);
    if (!object(args) || !validate(args)) return addonError("addon_arguments", "Invalid add-on arguments");
    if (this.busy) return addonError("addon_busy", "This client already has an active add-on invocation");
    this.busy = true;
    try {
      if (mode !== "code" && item.package.manifest.services?.processes?.some(op => op.contribution === name)) {
        return addonError("mode_denied", "This mode does not allow add-on processes.");
      }
      const plan = this.processPlan(item, name);
      const processResult = plan && await plan.execute(AbortSignal.any([signal, AbortSignal.timeout(5000)]), () => {});
      active();
      if (processResult && !processResult.ok) {
        return { ok: false, code: processResult.code, exitCode: processResult.exitCode,
          stdout: processResult.stdout ?? "", stderr: processResult.stderr ?? "",
          truncated: processResult.truncated };
      }
      const result = await runAddon({ source: item.package.source, name, args, signal, started: () => { this.runnerStarts++; },
        broker: (request) => {
          const latest = active();
          const { path, op, key } = request;
          const allowedPath = (type: "read" | "search", path: unknown): path is string => {
            if (typeof path !== "string" || (path === "." ? type !== "search" : !relativePath(path))) return false;
            return latest.grants.some(scope => {
              if (type === "search" && !scope.startsWith("search:")) return false;
              const permitted = type === "search" ? scope.slice(7) : scope;
              return permitted === "." || permitted === path || path.startsWith(`${permitted}/`);
            }) && (!this.policy || validateCapability({ sessionId: "", turnId: "", capabilityType: type,
              pathPattern: this.workspace.locate(path) }, this.policy) === "allow");
          };
          if (op === "capability" && fields(request, ["op", "query"]) && object(request.query)) {
            const query = request.query;
            if (fields(query, ["type", "path"]) && (query.type === "read" || query.type === "search")) {
              try {
                if (!allowedPath(query.type, query.path)) return { available: false };
                if (query.type === "read") this.workspace.fileTarget(query.path);
                else this.workspace.locate(query.path);
                return { available: true };
              } catch { return { available: false }; }
            }
            if (fields(query, ["type"])) {
              if (query.type === "process") return { available: mode === "code" && !!processResult };
              if (query.type === "storage-read" || query.type === "storage-write") {
                return { available: latest.grants.includes("storage:local") && (mode === "code" || query.type === "storage-read") };
              }
            }
            return { available: false };
          }
          if (mode !== "code" && (op === "set" || op === "process")) {
            return addonError("mode_denied", "This mode allows only add-on inspection services.");
          }
          if (op === "process" && fields(request, ["op"]) && processResult) {
            const { ok, stdout, stderr, exitCode, truncated } = processResult;
            return { ok, stdout, stderr, exitCode, truncated };
          }
          if ((op === "get" || op === "set") && fields(request, op === "get" ? ["op", "key"] : ["op", "key", "value"]) &&
              typeof key === "string" && /^[a-zA-Z0-9_-]{1,48}$/.test(key) && latest.grants.includes("storage:local") &&
              (op === "get" || (typeof request.value === "string" && Buffer.byteLength(request.value) <= 2048))) {
            return { value: this.lock.storage(id, revision, sha256(this.workspace.root), key,
              op === "get" ? undefined : request.value as string) };
          }
          if (op === "search" && fields(request, ["op", "path", "query"]) && text(request.query, 256) && allowedPath("search", path)) {
            const { entries, truncated } = this.workspace.search(path, request.query);
            return { entries, truncated };
          }
          if (op !== "read" || !fields(request, ["op", "path"])) return addonError("capability_denied", "Service not granted");
          if (!allowedPath("read", path)) {
            return addonError("capability_denied", `No profile grant for workspace read: ${JSON.stringify(path)}`);
          }
          const { content, totalLines, truncated } = this.workspace.read(path);
          return { content, totalLines, truncated };
        },
      });
      active();
      return result;
    } finally { this.busy = false; }
  }
}
