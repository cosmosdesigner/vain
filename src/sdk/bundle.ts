import { createHash } from "node:crypto";
import type { PortableManifest } from "./index.js";

const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

/** Node authoring utility, never loaded in the guest. The installing host
 * independently validates the manifest, entry, digest and requested grants. */
export function bundle(manifest: Omit<PortableManifest, "entrySha256">, source: string) {
  if (!/^[a-zA-Z0-9_-]{1,60}\.js$/.test(manifest.entry) || !source.isWellFormed() || !source ||
      source.includes("\0") || Buffer.byteLength(source) > 256 * 1024) throw new Error("Invalid portable entry");
  const raw = JSON.stringify({ ...manifest, entrySha256: hash(source) });
  const sha256 = hash(JSON.stringify([raw, manifest.entry, source]));
  const archive = JSON.stringify({ format: 1, sha256, files: { "manifest.json": raw, [manifest.entry]: source } });
  if (Buffer.byteLength(raw) > 24 * 1024 || Buffer.byteLength(archive) > 384 * 1024) throw new Error("Package too large");
  return { sha256, archive };
}
