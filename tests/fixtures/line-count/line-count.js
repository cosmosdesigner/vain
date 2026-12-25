"use strict";
globalThis.vainAddon = {
  invoke(name, { path }, host) {
    if (name !== "line_count" && name !== "count_lines") return { ok: false, code: "unknown_command" };
    const { totalLines } = host.read(path);
    return { ok: true, path, lines: totalLines };
  },
};
