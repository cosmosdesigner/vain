import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { addonError, verifiedPackage, type Package } from "./addon-package.js";
import type { PortableManifest } from "../sdk/index.js";
import { createPrivateFileSync, ownerControlled } from "./private-state.js";

type Trust = "trusted" | "third-party";
export type LockedAddon = {
  package: Package; previous?: Package; trust: Trust; enabled: boolean; grants: string[]; revision: string;
};
// ':' cannot occur in a portable read scope. New process code requires fresh grants.
export const grantScopes = (manifest: PortableManifest, digest: string) => [
  ...manifest.capabilities.map(({ pathPattern }) => pathPattern),
  ...(manifest.services?.search ?? []).map(path => `search:${path}`),
  ...(manifest.services?.storage ? ["storage:local"] : []),
  ...(manifest.services?.processes ?? []).map(op => `process:${op.contribution}:${digest}`),
];
export const scopes = (pkg: Package) => grantScopes(pkg.manifest, pkg.digest);
type Row = {
  manifest: string; source: string; digest: string;
  previous_manifest: string | null; previous_source: string | null; previous_digest: string | null;
  trust: Trust; enabled: number; grants: string; revision: string;
};
const beforeCommit = channel("vain:addons:before-commit");
const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

/** The profile lockfile is also the immutable payload store. A SQLite transaction
 * commits both together; an interrupted writer leaves the last committed version. */
export class AddonLock {
  constructor(private readonly file: string) {}

  private exists() {
    try {
      const info = lstatSync(this.file);
      if (!info.isFile() || info.nlink !== 1 || !ownerControlled(this.file, info, 0o022)) {
        return addonError("untrusted_lockfile", "Add-on lockfile is not an owner-controlled regular file");
      }
      return true;
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }

  private db<T>(write: boolean, action: (db?: DatabaseSync) => T): T {
    if (!this.exists()) {
      if (!write) return action();
      if (process.platform === "win32") {
        try { createPrivateFileSync(this.file); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        if (!this.exists()) return addonError("untrusted_lockfile", "Add-on lockfile disappeared during initialization");
      }
    }
    // Open read/write to allow SQLite to recover a hot journal after process death.
    const db = new DatabaseSync(this.file);
    try {
      db.exec("PRAGMA busy_timeout = 1000; PRAGMA trusted_schema = OFF; PRAGMA secure_delete = ON; PRAGMA synchronous = FULL");
      if (!write) return action(db);
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(`CREATE TABLE IF NOT EXISTS addons_v1 (
          id TEXT PRIMARY KEY, manifest TEXT NOT NULL, source TEXT NOT NULL, digest TEXT NOT NULL,
          previous_manifest TEXT, previous_source TEXT, previous_digest TEXT, trust TEXT NOT NULL,
          enabled INTEGER NOT NULL, grants TEXT NOT NULL, revision TEXT NOT NULL
        ) STRICT`);
        const result = action(db);
        if (beforeCommit.hasSubscribers) beforeCommit.publish(undefined);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally { db.close(); }
  }

  private rows(db?: DatabaseSync, id?: string): LockedAddon[] {
    if (!db?.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'addons_v1' AND type = 'table'").get()) return [];
    const rows = (id === undefined ? db.prepare("SELECT * FROM addons_v1 ORDER BY id LIMIT 17").all()
      : db.prepare("SELECT * FROM addons_v1 WHERE id = ?").all(id)) as unknown as (Row & { id: string })[];
    if (rows.length > 16) addonError("package_limit", "At most 16 add-ons are allowed per profile");
    return rows.map((row) => {
      const pkg = verifiedPackage(row.manifest, row.source, row.digest);
      const previous = row.previous_digest === null ? undefined
        : verifiedPackage(row.previous_manifest!, row.previous_source!, row.previous_digest);
      const grants: unknown = JSON.parse(row.grants);
      if (pkg.manifest.id !== row.id || (previous && previous.manifest.id !== row.id) ||
          !Array.isArray(grants) || grants.some((grant) => !scopes(pkg).includes(grant)) ||
          (row.trust !== "trusted" && row.trust !== "third-party") || (row.enabled !== 0 && row.enabled !== 1)) {
        return addonError("invalid_lockfile", "Add-on lockfile contains invalid metadata");
      }
      return { package: pkg, previous, trust: row.trust, enabled: row.enabled === 1, grants, revision: row.revision };
    });
  }

  list() { return this.db(false, (db) => this.rows(db)); }
  get(id: string) { return this.db(false, (db) => this.rows(db, id)[0]); }

  storage(id: string, revision: string, workspace: string, key: string, value?: string) {
    return this.db(value !== undefined, db => {
      const current = this.rows(db, id)[0];
      if (!db || !current?.enabled || current.revision !== revision || !current.grants.includes("storage:local")) {
        return addonError("capability_denied", "Storage access denied");
      }
      if (value === undefined) {
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='addon_data' AND type='table'").get()) return null;
        return (db.prepare("SELECT value FROM addon_data WHERE id=? AND workspace=? AND key=?")
          .get(id, workspace, key)?.value as string | undefined) ?? null;
      }
      db.exec("CREATE TABLE IF NOT EXISTS addon_data(id TEXT, workspace TEXT, key TEXT, value TEXT, PRIMARY KEY(id,workspace,key)) STRICT");
      db.prepare("INSERT OR REPLACE INTO addon_data VALUES (?,?,?,?)").run(id, workspace, key, value);
      if (Number(db.prepare("SELECT COUNT(*) AS n FROM addon_data WHERE id=?").get(id)?.n) > 128) {
        return addonError("storage_limit", "Add-on storage quota exceeded");
      }
      return value;
    });
  }

  change(id: string, change: (rows: LockedAddon[], current?: LockedAddon) => Omit<LockedAddon, "revision"> | undefined) {
    this.db(true, (db) => {
      const rows = this.rows(db);
      const item = change(rows, rows.find(({ package: pkg }) => pkg.manifest.id === id));
      if (!item) {
        if (db!.prepare("SELECT 1 FROM sqlite_schema WHERE name='addon_data' AND type='table'").get()) {
          db!.prepare("DELETE FROM addon_data WHERE id=?").run(id);
        }
        db!.prepare("DELETE FROM addons_v1 WHERE id = ?").run(id);
        return;
      }
      const { package: pkg, previous } = item;
      db!.prepare(`INSERT OR REPLACE INTO addons_v1 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, pkg.manifestText, pkg.source, pkg.digest, previous?.manifestText ?? null, previous?.source ?? null,
        previous?.digest ?? null, item.trust, +item.enabled, JSON.stringify(item.grants), randomUUID(),
      );
    });
  }
}
