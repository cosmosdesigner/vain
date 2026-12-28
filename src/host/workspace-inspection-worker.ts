import { parentPort, workerData } from "node:worker_threads";
import { Workspace } from "./workspace.js";
import { ToolError } from "../core/tool-error.js";

const { root, name, args } = workerData;
try {
  const workspace = new Workspace(root);
  if (workspace.root !== root) throw new ToolError("stale_workspace", "Workspace root changed");
  if (name !== "read" && name !== "search") throw new Error("Unrecognized inspection");
  const result = name === "read" ? workspace.read(args.path, args.startLine, args.endLine)
    : workspace.search(args.path, args.query);
  parentPort!.postMessage({ result });
} catch (error) {
  parentPort!.postMessage(error instanceof ToolError ? { code: error.code, message: error.message } : {});
}
