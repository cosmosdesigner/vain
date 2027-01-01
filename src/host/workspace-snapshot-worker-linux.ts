import { parentPort, workerData } from "node:worker_threads";
import { copyLinuxSnapshot } from "./workspace-snapshot-linux.js";

copyLinuxSnapshot(workerData.root, workerData.directory);
parentPort!.postMessage("complete");
