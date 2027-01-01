import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { hostPlatform } from "./native-platform.js";
import { createWindowsPrivateDirectory, openNewPrivateFile, ownerControlled } from "./private-state.js";
import { setTimeout as delay } from "node:timers/promises";
import * as AjvNamespace from "ajv";
import { validModelMeasurements, type CatalogModel } from "../core/routing.js";
import { checkModelBudget } from "../core/session-context.js";
import type { TurnBudget } from "../core/coding-turn.js";
import type { Profile } from "./coding-application.js";
import type { McpServerConfig } from "./mcp.js";

export type ProfileKind = Exclude<Profile["kind"], "local">;
export type ChatGPTSettings = { allowRemoteInference?: boolean; openAIHostId?: string; openRouterApiKey?: string };
export type AddonExecutable = { addon: string; executable: string; metadata?: string };
export type DailyConfig = {
  models: CatalogModel[];
  turnBudget?: Partial<TurnBudget>;
  mcp?: { servers?: McpServerConfig[] };
  profiles?: {
    personal?: { commands?: "personal" | "restricted" | "disabled"; approveWrites?: boolean; allowRemoteInference?: boolean; openAIHostId?: string;
      openRouterApiKey?: string; addonExecutables?: AddonExecutable[]; allowedCommands?: string[] };
    work?: { commands?: "restricted" | "disabled"; approveWrites?: boolean; allowRemoteInference?: boolean; openAIHostId?: string;
      openRouterApiKey?: string; allowedCommands?: string[] };
  };
};
const text = { type: "string", minLength: 1, maxLength: 256 };
const bool = { type: "boolean" };
// Remote inference is a per-profile capability, not a per-profile-kind one: any non-local
// profile section may opt in with the same flags.
const remote = { allowRemoteInference: bool,
  openAIHostId: { type: "string", pattern: "^urn:uuid:[0-9a-fA-F-]{36}$" },
  openRouterApiKey: { type: "string", pattern: "^sk-or-v1-[a-zA-Z0-9_-]+$", maxLength: 256 } };
const allowedCommands = { allowedCommands: { type: "array", maxItems: 32, uniqueItems: true, items: {
  type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9._+-]*$", maxLength: 64,
} } };
const profiles = (commands: string[], extra = {}) => ({ type: "object", additionalProperties: false,
  properties: { commands: { enum: commands }, approveWrites: bool, ...extra } });
const validate = new AjvNamespace.default({ strictTypes: true }).compile<DailyConfig>({
  type: "object", required: ["models"], additionalProperties: false,
  properties: {
    turnBudget: { type: "object", additionalProperties: false, properties: {
      modelRounds: { type: "integer", minimum: 1, maximum: 100 },
      toolCalls: { type: "integer", minimum: 1, maximum: 200 },
      timeoutMs: { type: "integer", minimum: 1000, maximum: 900000 },
      maxActiveMs: { type: "integer", minimum: 1000, maximum: 3600000 },
      providerIdleMs: { type: "integer", minimum: 1000, maximum: 900000 },
      toolTimeoutMs: { type: "integer", minimum: 1000, maximum: 900000 },
      commandTimeoutMs: { type: "integer", minimum: 1000, maximum: 900000 },
      maxStagnantRounds: { type: "integer", minimum: 1, maximum: 20 },
      parallelReads: { type: "integer", minimum: 1, maximum: 4 },
      repeatFailures: { type: "integer", minimum: 1, maximum: 20 },
    }, not: { required: ["timeoutMs", "maxActiveMs"] } },
    mcp: { type: "object", required: [], additionalProperties: false, properties: {
      servers: { type: "array", maxItems: 8, items: {
        type: "object", required: ["id", "command", "allowlist"], additionalProperties: false, properties: {
          id: { type: "string", pattern: "^[A-Za-z0-9._-]{1,128}$" },
          command: { type: "string", minLength: 1, maxLength: 128 },
          args: { type: "array", maxItems: 32, items: { type: "string", maxLength: 1024, pattern: "^[^\\u0000]*$" } },
          allowlist: { type: "array", minItems: 1, maxItems: 8, items: {
            type: "object", required: ["name", "description", "inputSchema"], additionalProperties: false, properties: {
              name: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" },
              description: { type: "string", minLength: 1, maxLength: 256 },
              inputSchema: { type: "object", required: ["type", "additionalProperties"], properties: {
                type: { const: "object" }, additionalProperties: { const: false },
              } },
            },
          } },
        },
      } },
    } },
    profiles: { type: "object", additionalProperties: false, properties: {
      personal: profiles(["personal", "restricted", "disabled"], { ...remote, ...allowedCommands,
        addonExecutables: { type: "array", maxItems: 32, uniqueItems: true, items: {
          type: "object", required: ["addon", "executable"], additionalProperties: false,
          properties: { addon: text, executable: text, metadata: text },
        } },
      }),
      work: profiles(["restricted", "disabled"], { ...remote, ...allowedCommands }),
    } },
    models: { type: "array", maxItems: 40, items: {
      type: "object", additionalProperties: false,
      required: ["key", "runtime", "model", "contextTokens", "reserveTokens", "evidence", "tested"],
      properties: {
        key: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,48}$" }, runtime: { enum: ["ollama", "llama-server", "splash", "openai", "openrouter"] },
        model: text, endpoint: text, evidence: text, digest: { type: "string", pattern: "^(sha256:)?[a-f0-9]{64}$" },
        contextTokens: { type: "integer", maximum: 10_000_000 }, reserveTokens: { type: "integer" },
        tested: { type: "array", uniqueItems: true, items: { enum: ["read", "edit", "run"] } },
        measurements: { type: "array", minItems: 1, maxItems: 3, items: {
          type: "object", required: ["capability", "attempts", "successes"], additionalProperties: false,
          properties: {
            capability: { enum: ["read", "edit", "run"] },
            attempts: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            successes: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
          },
        } },
        chatOnly: { const: true },
        functionTools: { const: true },
        think: { oneOf: [{ type: "boolean" }, { type: "string" }] },
      }, not: { required: ["chatOnly", "functionTools"] },
      // Chat-only stays OpenAI-only; function tools also cover user-enabled OpenRouter entries.
      allOf: [
        { if: { anyOf: [{ required: ["chatOnly"] }, { required: ["functionTools"] }] }, then: { properties: {
          tested: { type: "array", maxItems: 0 },
        } }, else: { properties: { tested: { type: "array", minItems: 1 } } } },
        { if: { required: ["chatOnly"] }, then: { properties: { runtime: { const: "openai" } } } },
        { if: { required: ["functionTools"] }, then: { properties: { runtime: { enum: ["openai", "openrouter"] } } } },
      ],
    } },
  },
});

function validateMeasurements({ models }: DailyConfig) {
  for (const model of models) {
    if (!validModelMeasurements(model)) {
      throw new Error(`Invalid Vain config.json: ${model.key} measurements require unique task-validated capabilities and successes <= attempts`);
    }
  }
}

export const isProfile = (value: unknown): value is ProfileKind => value === "personal" || value === "work";
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
async function trustedFile(path: string) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || !ownerControlled(path, info, 0o022) || info.size > 64 * 1024) {
      throw new Error("Untrusted Vain configuration file; require a small owner-controlled regular file");
    }
    return await readFile(path, "utf8");
  } catch (error) { if (!absent(error)) throw error; }
}
export async function openDailyConfig(path: string, workspace: string, { readOnly = false } = {}) {
  const outside = (directory: string) => {
    const rel = relative(workspace, directory);
    if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) throw new Error("Vain state must be outside the workspace");
  };
  outside(path);
  // Resolve the closest existing ancestor before creating anything; a symlink can otherwise
  // redirect a new state directory into the untrusted workspace.
  let existing = path;
  while (true) {
    try { outside(await realpath(existing)); break; }
    catch (error) {
      if (!absent(error)) throw error;
      existing = join(existing, "..");
    }
  }
  if (!readOnly) {
    if (hostPlatform === "win32") createWindowsPrivateDirectory(path);
    else await mkdir(path, { mode: 0o700, recursive: true });
  }
  const directory = await realpath(path).catch((error: unknown) => {
    if (readOnly && absent(error)) return undefined;
    throw error;
  });
  if (directory) {
    outside(directory);
    const info = await lstat(directory);
    if (!info.isDirectory() || !ownerControlled(directory, info, 0o077)) {
      throw new Error("Vain state directory must be owned by you and private (0700 or private Windows ACL)");
    }
  }
  const location = directory ?? path;
  const file = join(location, "config.json");
  const raw = directory ? await trustedFile(file) : undefined;
  let config: unknown = { models: [] };
  if (raw !== undefined) {
    try { config = JSON.parse(raw); } catch { throw new Error("Invalid JSON in Vain config.json"); }
  }
  if (!validate(config)) throw new Error(`Invalid Vain config.json: ${validate.errors?.[0]?.instancePath || "/"} ${validate.errors?.[0]?.message}`);
  validateMeasurements(config);
  const keys = new Set<string>();
  const identities = new Set<string>();
  for (const model of config.models) {
    checkModelBudget(model);
    if (keys.has(model.key)) throw new Error(`Duplicate model key: ${model.key}`);
    keys.add(model.key);
    const endpoint = model.endpoint ? new URL(model.endpoint) : undefined;
    if (((model.runtime === "openai" || model.runtime === "openrouter") && endpoint) || (endpoint &&
      (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
       endpoint.pathname !== "/" || endpoint.search || endpoint.hash))) {
      throw new Error(`Invalid provider origin for ${model.key}`);
    }
    const origin = endpoint?.origin ?? (model.runtime === "ollama" ? "http://127.0.0.1:11434" :
      model.runtime === "llama-server" ? "http://127.0.0.1:9931" :
      model.runtime === "openrouter" ? "https://openrouter.ai" : "https://api.openai.com");
    const identity = JSON.stringify([model.runtime, model.model, origin]);
    if (identities.has(identity)) throw new Error(`Duplicate model/backend identity: ${model.key}`);
    identities.add(identity);
  }
  const bindingFile = join(location, `profile-${createHash("sha256").update(workspace).digest("hex")}`);
  const readBinding = async () => {
    if (!directory) return undefined;
    const binding = (await trustedFile(bindingFile))?.trim();
    if (binding !== undefined && !isProfile(binding)) throw new Error("Invalid Vain workspace profile binding");
    return binding;
  };
  async function updateConfig(profile: ProfileKind, edit: (current: DailyConfig) => DailyConfig) {
      if (readOnly) throw new Error("Cannot save ChatGPT settings in read-only mode.");
      const lockPath = join(location, ".config-write.lock");
      const acquire = async () => {
        for (let attempt = 0; ; attempt++) {
          try { return await openNewPrivateFile(lockPath); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            if (attempt === 20) throw new Error("Vain config is locked. Close other settings editors and retry.");
            await delay(25);
          }
        }
      };
      const lock = await acquire();
      try {
        const fresh = await openDailyConfig(location, workspace, { readOnly: true });
        if (fresh.binding !== profile) throw new Error("ChatGPT settings require the active bound profile.");
         const next = edit(fresh.config);
         if (!validate(next)) throw new Error("Invalid settings or model catalogue limit reached.");
         validateMeasurements(next);
        const contents = `${JSON.stringify(next, null, 2)}\n`;
        if (Buffer.byteLength(contents) > 64 * 1024) throw new Error("Updated Vain config.json exceeds 64 KiB.");
        const temporary = join(location, `.config-${randomUUID()}.tmp`);
        const output = await openNewPrivateFile(temporary);
        try {
          try { await output.writeFile(contents); }
          finally { await output.close(); }
          await rename(temporary, file);
        } finally { await unlink(temporary).catch(() => {}); }
        return next;
      } finally {
        try { await lock.close(); }
        finally { await unlink(lockPath); }
      }
  }
  return {
    config, file, directory: location, database: join(location, "sessions.sqlite"),
    configPresent: raw !== undefined,
    binding: await readBinding(),
    saveChatGPTSettings: (profile: ProfileKind, settings: ChatGPTSettings) => updateConfig(profile, (current) => ({
      ...current, profiles: { ...current.profiles, [profile]: { ...current.profiles?.[profile], ...settings } },
    })),
    saveChatGPTModel: (profile: ProfileKind, model: CatalogModel) => updateConfig(profile, (current) => {
      const active = current.profiles?.[profile];
      if (!active?.allowRemoteInference || !active.openAIHostId) throw new Error("Enable ChatGPT in the active profile first.");
      checkModelBudget(model);
      if (current.models.some((entry) => entry.key === model.key ||
        (entry.runtime === "openai" && entry.model === model.model))) {
        throw new Error("This model or catalogue key already exists. Reopen /models.");
      }
      return { ...current, models: [...current.models, model] };
    }),
    saveOpenRouterModel: (profile: ProfileKind, model: CatalogModel) => updateConfig(profile, (current) => {
      if (model.runtime !== "openrouter") throw new Error("OpenRouter model entries must use the openrouter runtime.");
      const active = current.profiles?.[profile];
      if (!active?.allowRemoteInference || !active.openRouterApiKey) {
        throw new Error("Enable remote inference and configure an OpenRouter API key in the active profile first.");
      }
      checkModelBudget(model);
      if (current.models.some((entry) => entry.key === model.key ||
        (entry.runtime === "openrouter" && entry.model === model.model))) {
        throw new Error("This OpenRouter model or catalogue key already exists. Reopen /models.");
      }
      return { ...current, models: [...current.models, model] };
    }),
    saveAllowedCommands: (profile: ProfileKind, commands: string[]) => updateConfig(profile, (current) => {
      const active = current.profiles?.[profile];
      if (!active) throw new Error(`Profile ${profile} is not configured yet.`);
      return { ...current, profiles: { ...current.profiles, [profile]: { ...active, allowedCommands: commands } } };
    }),
    setChatGPTModelMode: (profile: ProfileKind, hostId: string, model: CatalogModel, enable: boolean) => updateConfig(profile, (current) => {
      const active = current.profiles?.[profile];
      if (!active?.allowRemoteInference || active.openAIHostId !== hostId) throw new Error("ChatGPT settings changed. Restart Vain.");
      const previous = current.models.find(({ key }) => key === model.key);
      if (!previous || previous.runtime !== "openai" || previous.model !== model.model || (!previous.chatOnly && !previous.functionTools)) {
        throw new Error("This model configuration changed. Reopen /models.");
      }
      const { chatOnly: _chat, functionTools: _functions, ...base } = previous;
      const next: CatalogModel = enable
        ? { ...base, functionTools: true, evidence: "Function round-trip checked on activation; task capabilities not evaluated" }
        : { ...base, chatOnly: true, evidence: "Chat only; no tool capabilities tested" };
      return { ...current, models: current.models.map((entry) => entry === previous ? next : entry) };
    }),
    async assertUnbound() {
      if (await readBinding()) throw new Error("This workspace was bound to a profile. Restart Vain to use it.");
    },
    async bind(profile: ProfileKind) {
      if (readOnly) throw new Error("Cannot bind a profile in read-only mode");
      try {
        const output = await openNewPrivateFile(bindingFile);
        try { await output.writeFile(`${profile}\n`); }
        finally { await output.close(); }
      }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      if (await readBinding() !== profile) throw new Error("This workspace is already bound to another profile");
    },
  };
}
