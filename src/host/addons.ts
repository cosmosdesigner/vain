import { join } from "node:path";
import * as AjvNamespace from "ajv";
import type { CodingTool, ToolResult } from "../core/coding-turn.js";
import type { ExtensionPolicy, PortableContribution } from "../sdk/index.js";
import { validateCapability } from "../sdk/policy.js";
import { AddonLock, scopes, type LockedAddon } from "./addon-lock.js";
import { addonError, inspectPackage, object, relativePath } from "./addon-package.js";
import { runAddon } from "./addon-runner.js";
import { Workspace } from "./workspace.js";

type Action = "install" | "update" | "rollback";
type ReviewDecision = "allow" | "deny";
const ajv = new AjvNamespace.default({ ownProperties: true });

function summary(item: LockedAddon) {
  return { manifest: item.package.manifest, digest: item.package.digest, enabled: item.enabled,
    previous: item.previous?.manifest.version, trust: item.trust, grants: item.grants };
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

  constructor(directory: string, profile: "personal" | "work", workspace: string, private readonly policy?: ExtensionPolicy) {
    this.lock = new AddonLock(join(directory, `addons-${profile}.lock.sqlite`));
    this.workspace = new Workspace(workspace);
    this.reserved = this.workspace.tools("disabled").map(({ definition }) => definition.name);
    this.reserved.push("vain_inspect");
  }

  list() { return this.lock.list().map(summary); }
  installed(id: string) { return summary(required(id, this.lock.get(id))); }
  async inspect(path: string, digest?: string) {
    const pkg = await inspectPackage(path, digest);
    return { manifest: pkg.manifest, digest: pkg.digest };
  }

  async review(action: Action, source: string, options: { digest?: string; trusted?: boolean; id?: string } = {}) {
    const pkg = action === "rollback" ? required(source, this.lock.get(source)).previous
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
      trust: current?.trust ?? trust,
      apply: (decision?: ReviewDecision) => {
        if (requested.length && decision !== "allow" && decision !== "deny") {
          return addonError("grant_review_required", "Review new read scopes before applying this change");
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

  tools(): CodingTool[] {
    return this.lock.list().filter(({ enabled }) => enabled).flatMap(({ package: pkg }) =>
      pkg.manifest.contributions.tools.map((definition) => ({
        definition,
        prepare: (args) => ({
          request: {},
          target: { addon: pkg.manifest.id, tool: definition.name, digest: pkg.digest },
          execute: (signal) => this.invoke(pkg.manifest.id, "tools", definition.name, args, signal, pkg.digest),
        }),
      })));
  }

  command(id: string, name: string, input: unknown, signal: AbortSignal = new AbortController().signal) {
    return this.invoke(id, "commands", name, input, signal);
  }

  private async invoke(id: string, kind: "tools" | "commands", name: string,
    args: unknown, signal: AbortSignal, digest?: string): Promise<ToolResult> {
    const item = required(id, this.lock.get(id));
    const active = () => {
      signal.throwIfAborted();
      const latest = this.lock.get(id);
      if (!latest?.enabled) return addonError("addon_disabled", "Add-on is disabled or removed");
      if (latest.revision !== item.revision || (digest && latest.package.digest !== digest)) {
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
      const result = await runAddon({ source: item.package.source, name, args, signal, started: () => { this.runnerStarts++; },
        read: (path) => {
          const latest = active();
          if (!relativePath(path) || !latest.grants.some((scope) => scope === "." || scope === path || path.startsWith(`${scope}/`)) ||
              (this.policy && validateCapability({ sessionId: "", turnId: "", capabilityType: "read", pathPattern: path }, this.policy) !== "allow")) {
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
