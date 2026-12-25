import { channel } from "node:diagnostics_channel";

channel("vain:addons:before-commit").subscribe(() => process.kill(process.pid, "SIGKILL"));
