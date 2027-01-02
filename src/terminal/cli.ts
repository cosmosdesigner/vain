#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { channel } from "node:diagnostics_channel";
import { enableInteractiveCompileCache } from "./compile-cache.js";
import { importInteractiveInk } from "./interactive-ink.js";

async function main() {
  const stateDirectory = (path?: string) => resolve(path ?? join(homedir(), ".vain"));
  if (process.argv[2] === "login" || process.argv[2] === "logout") {
    const { values } = parseArgs({ args: process.argv.slice(3), options: {
      profile: { type: "string" }, "state-dir": { type: "string" },
    } });
    const { isProfile, openDailyConfig } = await import("../host/daily-config.js");
    if (values.profile !== undefined && !isProfile(values.profile)) throw new Error("Use --profile personal or work");
    const { OpenAILogin } = await import("../providers/openai-login.js");
    const state = await openDailyConfig(stateDirectory(values["state-dir"]), realpathSync(process.cwd()), { readOnly: process.argv[2] === "logout" });
    const kind = values.profile ?? state.binding ?? "personal";
    const profile = state.config.profiles?.[kind];
    if (process.argv[2] === "logout" && !profile?.openAIHostId) {
      throw new Error(`Configure the original profiles.${kind}.openAIHostId to remove its local login.`);
    }
    if (process.argv[2] === "login" && (!profile?.allowRemoteInference || !profile.openAIHostId)) {
      throw new Error(`Enable profiles.${kind}.allowRemoteInference and configure profiles.${kind}.openAIHostId first.`);
    }
    const login = new OpenAILogin(undefined, profile?.openAIHostId);
    if (process.argv[2] === "login") {
      const cancellation = new AbortController();
      const cancel = () => cancellation.abort(new Error("ChatGPT sign-in cancelled."));
      process.once("SIGINT", cancel);
      process.once("SIGTERM", cancel);
      try {
        const granted = await login.login(cancellation.signal);
        if (!granted) throw new Error("ChatGPT plan access was not granted; no models are available.");
        const signal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(8000)]);
        const models = await login.discover(undefined, true, signal);
        if (!models.length) throw new Error("ChatGPT account connected, but no models are available.");
        console.log(`Conta ChatGPT ligada. ${models.length} modelo(s) disponível(eis).`);
      } finally {
        process.removeListener("SIGINT", cancel);
        process.removeListener("SIGTERM", cancel);
      }
    } else {
      await login.logout();
      console.log("Ligação ChatGPT terminada localmente.");
    }
    return;
  }
  if (process.argv[2] === "doctor") {
    const usage = "Usage: vain doctor [--offline] [--profile personal|work] [--state-dir DIR]";
    const { values } = (() => {
      try {
        return parseArgs({ args: process.argv.slice(3), options: {
          profile: { type: "string" }, "state-dir": { type: "string" },
          offline: { type: "boolean" }, help: { type: "boolean", short: "h" },
        } });
      } catch {
        throw new Error(usage);
      }
    })();
    if (values.help) {
      console.log(`${usage}
  --offline checks local prerequisites without contacting providers, reading configuration
  contents or changing state. Without it, doctor also runs loopback and disposable probes.`);
      return;
    }
    if (values.offline) {
      if (values.profile !== undefined && values.profile !== "personal" && values.profile !== "work") {
        throw new Error("Use --profile personal or work");
      }
      const { offlineDoctor } = await import("./offline-doctor.js");
      const report = await offlineDoctor(stateDirectory(values["state-dir"]), values.profile);
      console.log(JSON.stringify(report, null, 2));
      if (Object.values(report.checks).some(({ status }) => status === "blocked")) process.exitCode = 1;
      return;
    }
    const { doctor } = await import("../host/doctor.js");
    const report = await doctor(realpathSync(process.cwd()), stateDirectory(values["state-dir"]), values.profile);
    console.log(JSON.stringify(report, null, 2));
    if (!report.runtime.supported || ["invalid-or-unreadable", "profile-conflict"].includes(report.config)) process.exitCode = 1;
    return;
  }
  if (process.argv[2] === "addons") {
    const action = process.argv[3];
    if (action === "validate" || action === "pack" || action === "template") {
      const { addonAuthoring } = await import("./addon-authoring.js");
      const output = await addonAuthoring(action, process.argv.slice(4));
      // The exact SDK bytes matter at the host's maximum archive size.
      process.stdout.write(action === "pack" ? output : `${output}\n`);
      return;
    }
    const { addonCli } = await import("./addon-cli.js");
    console.log(JSON.stringify(await addonCli(process.argv.slice(3), realpathSync(process.cwd()), stateDirectory), null, 2));
    return;
  }
  const { values } = parseArgs({ options: {
    help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" },
    ui: { type: "string" }, profile: { type: "string" }, model: { type: "string" },
    "state-dir": { type: "string" }, metrics: { type: "boolean" }, details: { type: "boolean" }, scrollback: { type: "boolean" },
  } });
  if (values.help) {
    console.log(`Usage: vain [--ui toad|ink] [--profile personal|work] [--model KEY] [--state-dir DIR] [--details] [--scrollback] [--metrics]
 Run from the target workspace in an interactive terminal. First run? Start with vain doctor --offline.
 In Vain, use /help for first steps, /status for current state, /history for activity, or /report for sanitized counts.
       Toad is the default; --ui ink or --ui toad switches explicitly. Toad is experimental and requires a prepared checkout.
       --details, --scrollback and --metrics are Ink-only.
       --scrollback writes answers to the terminal history for native scrolling.
  vain --version
  vain login [--profile personal|work] [--state-dir DIR]
  vain logout [--profile personal|work] [--state-dir DIR]
  vain doctor [--offline] [--profile personal|work] [--state-dir DIR]
      --offline checks onboarding prerequisites without contacting providers or changing state.
 vain addons list | info ID | inspect PATH | install PATH | update PATH | rollback ID
 vain addons enable ID | disable ID | remove ID | grant ID SCOPE | revoke ID SCOPE | invoke ID COMMAND JSON
 Offline authoring (no profile or state): vain addons validate FILE.vain-addon
   vain addons pack < input.json      JSON {manifest, source} in; archive out
   vain addons template               starter JSON to stdout
 Options: --profile personal|work, --state-dir DIR, --digest SHA256 (inspect/install/update),
--grants allow|deny (install/update/rollback), --trusted (install label only).`);
    return;
  }
  if (values.version) {
    console.log(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version);
    return;
  }
  const ui = values.ui ?? "toad";
  if (ui !== "ink" && ui !== "toad") throw new Error("Use --ui ink or toad");
  if (ui === "toad") {
    const unsupported = (["details", "scrollback", "metrics"] as const).filter((flag) => values[flag]);
    if (unsupported.length) throw new Error(`--ui toad does not support ${unsupported.map((flag) => `--${flag}`).join(", ")}`);
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Vain needs an interactive terminal. See vain --help.");
  const profile = values.profile;
  if (profile !== undefined && profile !== "personal" && profile !== "work") throw new Error("Use --profile personal or work");
  if (values.model !== undefined && !/^[\w-]{1,48}$/.test(values.model)) throw new Error("Invalid --model key");
  const workspace = realpathSync(process.cwd());
  const directory = stateDirectory(values["state-dir"]);
  if (ui === "toad") {
    const { launchToad } = await import("./launch-toad.js");
    process.exitCode = await launchToad(workspace, directory, profile, values.model);
    return;
  }
  enableInteractiveCompileCache(workspace);
  const outbound = channel("undici:request:create");
  let startupRequests = 0;
  let providerRequested: (() => boolean) | undefined;
  const observe = () => { if (!providerRequested?.()) startupRequests++; };
  if (values.metrics) outbound.subscribe(observe);
  try {
    const [{ render }, { createElement }, { Interface }, { Conversation }] = await Promise.all([
      importInteractiveInk(), import("react"), import("./interface.js"), import("./conversation.js"),
    ]);
    const conversation = new Conversation(workspace, directory, profile, values.model);
    providerRequested = () => conversation.providerRequested;
    const instance = render(createElement(Interface, { conversation, initialDetails: values.details, scrollback: values.scrollback }), {
      // We already require a TTY. Do not let Ink's CI autodetection place this
      // interactive UI in the primary buffer above the user's shell history.
      interactive: true, exitOnCtrlC: false, alternateScreen: !values.scrollback, incrementalRendering: true, concurrent: true,
      // Ink's cursor-based renderer can clear the primary scrollback and replay
      // Static output after resize. Its screen-reader renderer only erases live lines.
      isScreenReaderEnabled: values.scrollback || undefined,
      maxFps: 60, patchConsole: false,
    });
    try { await instance.waitUntilExit(); }
    finally {
      await conversation.shutdown();
      if (values.metrics) console.log(`VAIN_METRICS ${JSON.stringify({
         discoveryRequests: 0, routingInferenceCalls: 0, turnInferenceCalls: 0, ...conversation.metrics, startupRequests,
         addonRunnerStarts: conversation.client?.runnerStarts ?? 0,
      })}`);
    }
  } finally { if (values.metrics) outbound.unsubscribe(observe); }
}
void main().catch((error: unknown) => {
  process.exitCode = 1;
  const text = error instanceof Error ? error.message : "Unexpected error";
  console.error(`vain: ${text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")}`);
});
