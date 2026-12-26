globalThis.vainAddon = {
  invoke(name, input, host) {
    const result = host.process();
    return {
      ok: result.ok,
      operation: name,
      text: result.stdout + (result.truncated.stdout ? "\n[truncated]" : ""),
      truncated: result.truncated.stdout,
      exitCode: result.exitCode,
    };
  },
};
