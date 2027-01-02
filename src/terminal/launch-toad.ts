import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

function assertInCheckout(checkout: string, path: string, label: string) {
  const fromCheckout = relative(checkout, realpathSync(path));
  if (isAbsolute(fromCheckout) || fromCheckout === ".." || fromCheckout.startsWith(`..${sep}`)) {
    throw new Error(`${label} must be inside the Vain checkout`);
  }
}

function requireFile(path: string, mode: number, message: string) {
  try {
    if (statSync(path).isFile()) {
      accessSync(path, mode);
      return;
    }
  } catch {
    // Report the prerequisite instead of a low-level filesystem error.
  }
  throw new Error(message);
}

export async function launchToad(workspace: string, stateDirectory: string, profile?: string, model?: string): Promise<number> {
  // Both src/terminal and build/terminal are two levels below the checkout.
  const checkout = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
  const ui = join(checkout, "ui", "main.py");
  const bridge = join(checkout, "build", "ui-bridge", "server.js");
  const configuredPython = process.env.VAIN_TOAD_PYTHON;
  if (configuredPython !== undefined && !isAbsolute(configuredPython)) {
    throw new Error("VAIN_TOAD_PYTHON must be an absolute path to a Python executable");
  }
  const python = configuredPython ?? join(checkout, ".tmp-cache", "toad-venv", "bin", "python");
  requireFile(ui, constants.R_OK, "Toad UI is missing or unreadable (ui/main.py); use a Vain checkout.");
  assertInCheckout(checkout, ui, "Toad UI");
  requireFile(bridge, constants.R_OK, "Toad bridge is missing or unreadable (build/ui-bridge/server.js); build the Vain checkout first.");
  assertInCheckout(checkout, bridge, "Toad bridge");
  requireFile(python, constants.X_OK, configuredPython !== undefined
    ? "VAIN_TOAD_PYTHON does not point to an executable file."
    : "Toad Python is missing or not executable; prepare .tmp-cache/toad-venv or set VAIN_TOAD_PYTHON to an absolute executable path.");
  // A venv's executable can link to its base interpreter. Keep the venv path
  // when spawning so Python still finds pyvenv.cfg.
  if (configuredPython === undefined) assertInCheckout(checkout, dirname(python), "Toad venv");

  const child = spawn(python, [
    "-I", "-B", ui, process.execPath, bridge, workspace, stateDirectory, profile ?? "", model ?? "",
  ], { cwd: checkout, stdio: "inherit", shell: false });

  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const forward = (signal: NodeJS.Signals) => { child.kill(signal); };
  for (const signal of signals) process.on(signal, forward);
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once("error", (error) => reject(new Error(`Could not run Toad Python: ${error.message}`)));
      child.once("close", (code, signal) => resolve(code ?? (signal ? 128 + osConstants.signals[signal] : 1)));
    });
  } finally {
    for (const signal of signals) process.off(signal, forward);
  }
}
