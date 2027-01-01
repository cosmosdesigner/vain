import { closeSync, constants, fstatSync, mkdirSync, openSync, opendirSync, readFileSync,
  readlinkSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { excludedWorkspaceName } from "./workspace-path-policy.js";

const O_PATH = 0x200000; // Linux: inspect an inode without opening a device/FIFO.
const descriptor = (fd: number) => `/proc/self/fd/${fd}`;
const mountId = (fd: number) => {
  const id = /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];
  if (!id) throw new Error("Cannot establish snapshot mount boundary");
  return id;
};
const limit = { entries: 12_000, depth: 32, file: 16 * 1024 * 1024, total: 128 * 1024 * 1024 };
const privateNames = /^(?:\.git-credentials|\.docker|\.kube|\.azure|\.vault-token|\.pypirc|\.pgpass|\.gem|\.envrc)$/i;

export function copyLinuxSnapshot(root: string, directory: string) {
  let entries = 0, bytes = 0;
  const buffer = Buffer.alloc(64 * 1024);
  const checkPath = (fd: number, expected: string) => {
    if (readlinkSync(descriptor(fd)) !== expected) throw new Error("Snapshot source moved");
  };
  const walk = (fd: number, source: string, target: string, mount: string, depth: number) => {
    if (depth > limit.depth) throw new Error("Snapshot depth limit exceeded");
    checkPath(fd, source);
    const dir = opendirSync(descriptor(fd));
    try {
      for (let entry; (entry = dir.readSync());) {
        if (++entries > limit.entries) throw new Error("Snapshot entry limit exceeded");
        const name = entry.name;
        if (excludedWorkspaceName(name) || privateNames.test(name) || /[\\\u0000-\u001f\uFFFD]/u.test(name)) continue;
        const path = join(source, name), destination = join(target, name);
        const child = openSync(join(descriptor(fd), name), O_PATH | constants.O_NOFOLLOW);
        try {
          const info = fstatSync(child, { bigint: true });
          if (mountId(child) !== mount) continue;
          if (info.isDirectory()) {
            mkdirSync(destination, { mode: 0o700 });
            walk(child, path, destination, mount, depth + 1);
          } else if (info.isFile() && info.nlink === 1n) {
            if (info.size > BigInt(limit.file)) throw new Error("Snapshot file limit exceeded");
            checkPath(child, path);
            const input = openSync(descriptor(child), constants.O_RDONLY | constants.O_NONBLOCK);
            try {
              const output = openSync(destination, "wx", info.mode & 0o100n ? 0o700 : 0o600);
              try {
                let size = 0;
                for (;;) {
                  const n = readSync(input, buffer, 0, buffer.length, null);
                  if (!n) break;
                  size += n;
                  bytes += n;
                  if (size > limit.file || bytes > limit.total) throw new Error("Snapshot byte limit exceeded");
                  for (let written = 0; written < n;) {
                    const count = writeSync(output, buffer, written, n - written);
                    if (!count) throw new Error("Snapshot write failed");
                    written += count;
                  }
                }
                const after = fstatSync(input, { bigint: true });
                if (after.nlink !== 1n || after.size !== BigInt(size) ||
                    after.ctimeNs !== info.ctimeNs || after.mtimeNs !== info.mtimeNs) {
                  throw new Error("Snapshot source changed while reading");
                }
                checkPath(child, path);
              } finally { closeSync(output); }
            } finally { closeSync(input); }
          }
        } finally { closeSync(child); }
      }
    } finally { dir.closeSync(); }
    checkPath(fd, source);
  };
  const fd = openSync(root, O_PATH | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try { walk(fd, root, directory, mountId(fd), 0); } finally { closeSync(fd); }
}
