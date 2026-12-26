import { parseArgs } from "node:util";
import { openDailyApplication } from "../host/daily-application.js";
import type { ProfileKind } from "../host/daily-config.js";

export async function addonCli(args: string[], workspace: string, directory: (path?: string) => string) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    profile: { type: "string" }, "state-dir": { type: "string" },
    digest: { type: "string" }, grants: { type: "string" }, trusted: { type: "boolean" },
  } });
  const { profile, digest, grants, trusted } = values;
  const [action, ...operands] = positionals;
  const arity: Record<string, number> = { list: 0, inspect: 1, info: 1, install: 1, update: 1, rollback: 1,
    enable: 1, disable: 1, remove: 1, grant: 2, revoke: 2, invoke: 3 };
  if (!action || !Object.hasOwn(arity, action) || operands.length !== arity[action]) {
    throw new Error("See vain --help for add-on actions and operands");
  }
  if (profile !== undefined && profile !== "personal" && profile !== "work") throw new Error("Use --profile personal or work");
  if (digest !== undefined && (!/^[a-f0-9]{64}$/.test(digest) || !["inspect", "install", "update"].includes(action))) {
    throw new Error("Use --digest SHA256 with inspect, install or update");
  }
  if (grants !== undefined && ((grants !== "allow" && grants !== "deny") || !["install", "update", "rollback"].includes(action))) {
    throw new Error("Use --grants allow|deny with install, update or rollback");
  }
  if (trusted && action !== "install") throw new Error("Use --trusted only on install");
  const [source, name, input] = operands;
  const { client } = await openDailyApplication(workspace, directory(values["state-dir"]), profile as ProfileKind | undefined);
  if (!client) throw new Error("Bind a workspace profile first or pass --profile personal|work");
  const addons = await client.addons();
  switch (action) {
    case "list": return addons.list();
    case "inspect": return addons.inspect(source, digest);
    case "info": return addons.installed(source);
    case "install": case "update": case "rollback": {
      const { apply, ...review } = await addons.review(action, source, { digest, trusted });
      if (review.requested.length && grants === undefined) {
        console.log(JSON.stringify(review, null, 2));
        throw new Error("Review new read scopes and services, then select --grants allow|deny (pin the inspected package with --digest)");
      }
      return apply(grants);
    }
    case "enable": case "disable": return addons.enable(source, action === "enable");
    case "grant": case "revoke": return addons.grant(source, name, action === "grant");
    case "remove": addons.remove(source); return { removed: source };
    case "invoke": {
      const result = await addons.command(source, name, JSON.parse(input) as unknown);
      if (!result.ok) process.exitCode = 1;
      return result;
    }
  }
}
