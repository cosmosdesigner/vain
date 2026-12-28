globalThis.vainAddon = {
  invoke(name, input, host) {
    if (name !== "vain_test" && name !== "test") return { ok: false, error: "Unknown test operation" };
    const result = host.process();
    return {
      ok: result.ok,
      operation: name,
      command: "node --test",
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      truncated: result.truncated.stdout || result.truncated.stderr,
    };
  },
};
