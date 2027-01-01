import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join, parse, resolve, sep } from "node:path";
import { validateManifest, validateTool, type PortableManifest } from "../sdk/index.js";
import { ToolError } from "../core/tool-error.js";
import { sensitivePathName, unsafeWindowsComponent } from "./workspace-path-policy.js";

const manifestLimit = 24 * 1024;
const sourceLimit = 256 * 1024;
const archiveLimit = 384 * 1024;
export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
export const digestPattern = /^[a-f0-9]{64}$/;
const entryPattern = /^[a-zA-Z0-9_-]{1,60}\.js$/;
const identifier = /^[a-z][a-z0-9-]{0,62}$/;
const toolName = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*))*))?(?:\+[\dA-Za-z-]+(?:\.[\dA-Za-z-]+)*)?$/;
const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type Package = { manifest: PortableManifest; source: string; digest: string; manifestText: string };
export const addonError = (code: string, message: string): never => { throw new ToolError(code, message); };
export const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const fields = (value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> =>
  object(value) && required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
export const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f-\x9f]/.test(value);
export function relativePath(path: unknown): path is string {
  return text(path, 1024) && !/[\\:]/.test(path) && path.split("/").every((part) => part && part !== "." && part !== "..");
}

const invalid = (reason: string): never => addonError("invalid_package", reason);
function validateInputSchema(value: unknown) {
  // Bounded, non-recursive and without regex, refs or executable schema extensions.
  if (!fields(value, ["type", "properties", "additionalProperties"], ["required"]) ||
      value.type !== "object" || value.additionalProperties !== false || !object(value.properties) ||
      Object.keys(value.properties).length > 16) invalid("Expected a flat contribution input schema");
  const { properties, required } = value as { properties: Record<string, unknown>; required?: unknown };
  for (const [key, property] of Object.entries(properties)) {
    if (!toolName.test(key) || ["constructor", "prototype"].includes(key) ||
        !fields(property, ["type"], ["maxLength", "minLength"]) ||
        (property.type !== "string" && property.type !== "integer" && property.type !== "boolean") ||
        (property.type !== "string" && Object.keys(property).length !== 1) ||
        [property.minLength, property.maxLength].some((bound) => bound !== undefined &&
          (typeof bound !== "number" || !Number.isInteger(bound) || bound < 0 || bound > 4096))) invalid("Invalid input property");
  }
  if (required !== undefined && (!Array.isArray(required) || required.length > 16 ||
      new Set(required).size !== required.length || required.some((key) => typeof key !== "string" || !Object.hasOwn(properties, key)))) {
    invalid("Invalid required input properties");
  }
}

function parseJSON(source: string): unknown {
  try { return JSON.parse(source); } catch { return invalid("Invalid package JSON"); }
}

function manifestOf(raw: string): PortableManifest {
  if (Buffer.byteLength(raw) > manifestLimit || !raw.isWellFormed()) invalid("Manifest exceeds size or encoding limits");
  const m = parseJSON(raw);
  if (!fields(m, ["id", "name", "version", "sdkVersion", "capabilities", "entry", "entrySha256", "contributions"], ["description", "services"]) ||
      !text(m.id, 63) || !identifier.test(m.id) || !text(m.name, 100) || !text(m.version, 64) || !semver.test(m.version) ||
      !text(m.entry, 63) || !entryPattern.test(m.entry) || !text(m.entrySha256, 64) || !digestPattern.test(m.entrySha256) ||
      (m.description !== undefined && !text(m.description, 512)) || !Array.isArray(m.capabilities) ||
      m.capabilities.length > 16 || !fields(m.contributions, ["tools", "commands"]) || !validateManifest(m)) {
    return invalid("Invalid portable SDK manifest");
  }
  if (m.sdkVersion !== 1) addonError("sdk_mismatch", `Unsupported SDK version ${m.sdkVersion}; expected 1`);
  const scopes = new Set<string>();
  for (const cap of m.capabilities) {
    if (!fields(cap, ["type", "pathPattern"]) || cap.type !== "read" ||
        (cap.pathPattern !== "." && !relativePath(cap.pathPattern)) || scopes.has(cap.pathPattern as string)) {
      return invalid("Expected distinct workspace-relative read scopes");
    }
    scopes.add(cap.pathPattern as string);
  }
  const names = new Set<string>();
  for (const entries of [m.contributions.tools, m.contributions.commands]) {
    if (!Array.isArray(entries) || entries.length > 8) return invalid("Too many contributions or invalid contributions list");
    for (const entry of entries) {
      if (!fields(entry, ["name", "description", "inputSchema"]) || !text(entry.name, 64) || !toolName.test(entry.name) ||
          !text(entry.description, 256) || names.has(entry.name)) return invalid("Invalid or duplicate contribution");
      validateInputSchema(entry.inputSchema);
      if (!validateTool(entry)) return invalid("Invalid SDK tool definition");
      names.add(entry.name);
    }
  }
  if (m.services !== undefined) {
    const s = m.services;
    if (!fields(s, [], ["processes", "storage", "search"])) return invalid("Invalid service declarations");
    if (s.storage !== undefined && s.storage !== true) return invalid("Invalid storage declaration");
    if (s.search !== undefined && (!Array.isArray(s.search) || s.search.length > 16 ||
        new Set(s.search).size !== s.search.length || s.search.some(path => path !== "." && !relativePath(path)))) {
      return invalid("Invalid search scopes");
    }
    if (s.processes !== undefined) {
      if (!Array.isArray(s.processes) || s.processes.length > 16) return invalid("Invalid process declarations");
      const used = new Set<string>();
      for (const op of s.processes) {
        if (!fields(op, ["contribution", "executable", "args"], ["metadata", "requires"]) ||
            (op.requires !== undefined && op.requires !== "macos-seatbelt") ||
            typeof op.contribution !== "string" || !names.has(op.contribution) || used.has(op.contribution) ||
            !text(op.executable, 256) || !/^\/(?:usr\/bin|bin|Library\/Developer\/CommandLineTools\/usr\/bin)\/[a-zA-Z0-9_-]+$/.test(op.executable) ||
            !Array.isArray(op.args) || op.args.length > 48 || op.args.some(arg => !text(arg, 256) || !/^[ -~]+$/.test(arg)) ||
            (op.metadata !== undefined && (!text(op.metadata, 48) || !/^\.[a-z][a-z0-9_-]+$/.test(op.metadata)))) {
          return invalid("Expected a distinct contribution and literal process specification");
        }
        used.add(op.contribution);
      }
    }
  }
  return m as unknown as PortableManifest;
}

export function verifiedPackage(manifestText: string, source: string, expected?: string): Package {
  const manifest = manifestOf(manifestText);
  if (!source || !source.isWellFormed() || source.includes("\0") || Buffer.byteLength(source) > sourceLimit) {
    return invalid("Entry is empty or exceeds size or encoding limits");
  }
  if (sha256(source) !== manifest.entrySha256) addonError("digest_mismatch", "Entry digest does not match the manifest");
  const digest = sha256(JSON.stringify([manifestText, manifest.entry, source]));
  if (expected !== undefined && digest !== expected) addonError("digest_mismatch", "Package digest does not match the expected digest");
  return { manifest, source, digest, manifestText };
}

async function boundedFile(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) return invalid("Package file is not a bounded regular file");
    const data = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < data.length) {
      const { bytesRead } = await file.read(data, size, data.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > limit) return invalid("Package file exceeds its byte limit");
    try { return decode.decode(data.subarray(0, size)); } catch { return invalid("Package file must be UTF-8"); }
  } finally { await file.close(); }
}

/** Decode the archive into an in-memory staging area, not to archive-selected paths. */
export async function inspectPackage(path: string, pin?: string): Promise<Package> {
  path = await realpath(resolve(path));
  const stat = await lstat(path);
  if (stat.isDirectory()) {
    const raw = await boundedFile(join(path, "manifest.json"), manifestLimit);
    const { entry } = manifestOf(raw);
    const source = await boundedFile(join(path, entry), sourceLimit);
    if (await realpath(path) !== path) return invalid("Bundle directory changed during inspection");
    return verifiedPackage(raw, source, pin);
  }
  return decodeArchive(await boundedFile(path, archiveLimit), pin);
}

/** Authoring validation accepts archive files only, not bundle directories or links. */
export async function inspectArchiveFile(input: string): Promise<Package> {
  const path = resolve(input);
  const root = parse(path).root;
  const windows = process.platform === "win32";
  const components = path.slice(root.length).split(sep);
  if (!components.at(-1)?.endsWith(".vain-addon") || (windows && root.startsWith("\\\\")) ||
      components.some(part => sensitivePathName.test(part) || part.toLowerCase() === ".vain" ||
        (windows && unsafeWindowsComponent(part)))) {
    return invalid("Select a local .vain-addon archive outside sensitive paths.");
  }
  if (await realpath(path) !== path || !(await lstat(path)).isFile()) {
    return invalid("Select a regular .vain-addon file without symbolic links.");
  }
  return decodeArchive(await boundedFile(path, archiveLimit));
}

export function decodeArchive(rawArchive: string, pin?: string): Package {
  if (Buffer.byteLength(rawArchive) > archiveLimit) return invalid("Archive too large");
  const envelope = parseJSON(rawArchive);
  if (!fields(envelope, ["format", "sha256", "files"]) || envelope.format !== 1 ||
      !text(envelope.sha256, 64) || !digestPattern.test(envelope.sha256) || !object(envelope.files) ||
      !Object.hasOwn(envelope.files, "manifest.json") || typeof envelope.files["manifest.json"] !== "string") {
    return invalid("Invalid versioned Vain archive");
  }
  const raw = envelope.files["manifest.json"];
  const { entry } = manifestOf(raw);
  if (!fields(envelope.files, ["manifest.json", entry]) || typeof envelope.files[entry] !== "string") {
    return invalid("Archive must contain only manifest.json and the contained JavaScript entry");
  }
  const pkg = verifiedPackage(raw, envelope.files[entry], envelope.sha256);
  if (pin !== undefined && pkg.digest !== pin) addonError("digest_mismatch", "Archive does not match the selected digest");
  return pkg;
}

export async function bundledPackages(): Promise<Package[]> {
  const file = await open(new URL("../addon-catalog.json", import.meta.url),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return invalid("Invalid catalog file");
    const items = parseJSON(await file.readFile("utf8"));
    if (!Array.isArray(items) || items.length > 16) return invalid("Invalid catalog");
    const seen = new Set<string>();
    return items.map(item => {
      if (!fields(item, ["id", "archive"]) || typeof item.archive !== "string") return invalid("Invalid catalog item");
      const pkg = decodeArchive(item.archive);
      if (item.id !== pkg.manifest.id || seen.has(item.id)) return invalid("Invalid catalog ID");
      seen.add(item.id);
      return pkg;
    });
  } finally { await file.close(); }
}
