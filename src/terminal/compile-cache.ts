import { lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { enableCompileCache, getCompileCacheDir } from "node:module";
import { userInfo } from "node:os";
import { posix as path } from "node:path";

/** Best-effort bytecode cache for the interactive CLI only. */
export function enableInteractiveCompileCache(workspace: string): void {
  if (process.platform !== "darwin" || process.env.NODE_DISABLE_COMPILE_CACHE === "1" ||
      process.env.NODE_COMPILE_CACHE !== undefined) return;

  try {
    if (getCompileCacheDir() !== undefined) return;
    // HOME can be a workspace or a temporary fixture. Use the OS account, not HOME/XDG/state.
    const uid = process.getuid?.();
    const { uid: accountUid, homedir: home } = userInfo();
    if (uid === undefined || uid !== process.geteuid?.() || uid !== accountUid ||
        !path.isAbsolute(home) || path.resolve(home) !== home || home === "/") return;

    const project = lstatSync(workspace);
    if (!project.isDirectory()) return;

    function safeDirectory(directory: string, ownerOnly: boolean, options?: { create: true; privateMode: boolean }): boolean {
      // Never follow a symlink, including at a parent.
      let info = lstatSync(directory, { throwIfNoEntry: false });
      if (!info && options?.create) {
        try {
          mkdirSync(directory, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        info = lstatSync(directory);
      }
      return info !== undefined && info.isDirectory() && (info.uid === uid || (!ownerOnly && info.uid === 0)) &&
        (info.mode & (options?.privateMode ? 0o077 : 0o022)) === 0 &&
        // Compare file identities, not path spelling (case/Unicode aliases on macOS).
        (info.dev !== project.dev || info.ino !== project.ino);
    }

    let directory = "/";
    if (!safeDirectory(directory, false)) return;
    for (const component of home.slice(1).split("/")) {
      directory = path.join(directory, component);
      if (!safeDirectory(directory, directory === home)) return;
    }
    if (realpathSync.native(home) !== home) return;

    // Separate from any future command cache. Node adds its own runtime-version directory.
    for (const component of [".cache", "vain", "interactive-node-v1"]) {
      directory = path.join(directory, component);
      if (!safeDirectory(directory, true, { create: true, privateMode: component !== ".cache" })) return;
    }

    // Node follows existing cache entries when opening them. Reject unsafe paths in
    // its managed layout as well, without depending on its version-directory names.
    for (const name of readdirSync(directory)) {
      const version = path.join(directory, name);
      if (!safeDirectory(version, true)) return;
      for (const entry of readdirSync(version)) {
        const info = lstatSync(path.join(version, entry));
        if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || (info.mode & 0o022) !== 0) return;
      }
    }
    enableCompileCache(directory);
  } catch {
    // Unavailable account, filesystem or Node cache: continue uncached.
  }
}
