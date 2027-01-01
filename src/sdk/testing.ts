import * as AjvNamespace from "ajv";
import type { ValidateFunction } from "ajv";
import type { PortableAddon, PortableCapabilityQuery, PortableContribution, PortableReadResult } from "./index.js";

type PortableHost = Parameters<PortableAddon["invoke"]>[2];
type SearchEntry = ReturnType<PortableHost["search"]>["entries"][number];

export interface PortableTestFixtures {
  readonly reads?: Readonly<Record<string, string | PortableReadResult>>;
  readonly searches?: readonly {
    readonly path: string;
    readonly query: string;
    readonly entries: readonly Readonly<SearchEntry>[];
    readonly truncated?: boolean;
  }[];
  readonly storage?: Readonly<Record<string, string>>;
}

/** Exact fixture paths, not filesystem paths or glob patterns. Omission denies access. */
export interface PortableTestGrants {
  readonly read?: readonly string[];
  readonly search?: readonly string[];
  readonly storageRead?: boolean;
  readonly storageWrite?: boolean;
}

export interface PortableTestOperation {
  readonly operation: "capability" | "read" | "search" | "storage-read" | "storage-write" | "process";
  readonly outcome: "allowed" | "denied" | "missing";
}

export class PortableTestError extends Error {
  constructor(readonly code: "addon_arguments" | "addon_contribution" | "capability_denied" | "fixture_missing") {
    super(code);
    this.name = "PortableTestError";
  }
}

export interface PortableAddonHarness {
  /** Snapshot in operation order. Never includes targets, arguments or payloads. */
  readonly history: readonly PortableTestOperation[];
  invoke(name: string, input: unknown, grants?: PortableTestGrants): ReturnType<PortableAddon["invoke"]>;
}

/** In-process unit testing for trusted callbacks only. Not a sandbox or production policy emulator. */
export function createPortableAddonHarness(
  addon: PortableAddon,
  options: { readonly contributions: readonly PortableContribution[]; readonly fixtures?: PortableTestFixtures },
): PortableAddonHarness {
  const ajv = new AjvNamespace.default({ ownProperties: true, addUsedSchema: false });
  const validators = new Map<string, ValidateFunction>();
  for (const { name, inputSchema } of options.contributions) {
    if (validators.has(name) || inputSchema.$async === true) throw new PortableTestError("addon_contribution");
    validators.set(name, ajv.compile(inputSchema));
  }

  const fixtures = structuredClone(options.fixtures ?? {});
  const reads = new Map(Object.entries(fixtures.reads ?? {}));
  const searches = fixtures.searches ?? [];
  const storage = new Map(Object.entries(fixtures.storage ?? {}));
  const history: PortableTestOperation[] = [];

  return {
    get history() { return history.map(entry => ({ ...entry })); },
    invoke(name, input, grants = {}) {
      const validate = validators.get(name);
      if (!validate) throw new PortableTestError("addon_contribution");
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        throw new PortableTestError("addon_arguments");
      }
      let args: Record<string, unknown>;
      try { args = structuredClone(input) as Record<string, unknown>; }
      catch { throw new PortableTestError("addon_arguments"); }
      if (!validate(args)) throw new PortableTestError("addon_arguments");

      const readable = new Set(grants.read);
      const searchable = new Set(grants.search);
      const storageRead = grants.storageRead === true;
      const storageWrite = grants.storageWrite === true;
      let active = true;
      const allowed = (query: PortableCapabilityQuery): boolean => {
        switch (query.type) {
          case "read": return readable.has(query.path);
          case "search": return searchable.has(query.path);
          case "storage-read": return storageRead;
          case "storage-write": return storageWrite;
          default: return false;
        }
      };
      const record = (operation: PortableTestOperation["operation"], outcome: PortableTestOperation["outcome"]) => {
        if (!active) throw new PortableTestError("capability_denied");
        history.push({ operation, outcome });
      };
      const access = <T>(operation: PortableTestOperation["operation"], granted: boolean, get: () => T | undefined): T => {
        if (!active) throw new PortableTestError("capability_denied");
        if (!granted) {
          record(operation, "denied");
          throw new PortableTestError("capability_denied");
        }
        const value = get();
        if (value === undefined) {
          record(operation, "missing");
          throw new PortableTestError("fixture_missing");
        }
        record(operation, "allowed");
        return value;
      };

      const host: PortableHost = {
        capability(query) {
          if (!active) return false;
          const granted = allowed(query);
          record("capability", granted ? "allowed" : "denied");
          return granted;
        },
        read(path) {
          const fixture = access("read", readable.has(path), () => reads.get(path));
          return typeof fixture === "string"
            ? { content: fixture, totalLines: fixture.match(/[^\n]*\n|[^\n]+$/g)?.length ?? 0, truncated: false }
            : { ...fixture };
        },
        search(path, query) {
          const fixture = access("search", searchable.has(path),
            () => searches.find(entry => entry.path === path && entry.query === query));
          return { entries: fixture.entries.map(entry => ({ ...entry })), truncated: fixture.truncated ?? false };
        },
        process() {
          record("process", "denied");
          throw new PortableTestError("capability_denied");
        },
        storage: {
          get: key => access("storage-read", storageRead, () => storage.get(key) ?? null),
          set: (key, value) => { access("storage-write", storageWrite, () => storage.set(key, value)); },
        },
      };
      try { return addon.invoke(name, args, host); }
      finally { active = false; }
    },
  };
}
