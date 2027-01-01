import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { LlamaServerProvider } from "../providers/llama-server-provider.js";
import { OllamaProvider } from "../providers/ollama-provider.js";
import { SplashProvider } from "../providers/splash-provider.js";
import { localLoginStatus } from "../providers/openai-login.js";
import { isProfile, openDailyConfig } from "./daily-config.js";
import { Workspace } from "./workspace.js";
import { prepareCommand } from "./workspace-command.js";
import { commandPlatform, hostPlatform, linuxSandboxNode, restrictedCandidate, systemExecutable,
  type CommandMode } from "./native-platform.js";
import { runAddon } from "./addon-runner.js";

type CapabilityStatus = "available" | "unavailable" | "disabled" | "unverified";
const capability = (status: CapabilityStatus, evidence: string) => ({ status, evidence });
type Capability = ReturnType<typeof capability>;
type RestrictedProbe = { status: "probe-passed" | "unavailable"; evidence: string };
const unverified = (evidence: string) => capability("unverified", evidence);
const checked = (ok: boolean, passed: string, failed: string) =>
  ok ? capability("available", passed) : capability("unavailable", failed);
const loopback = (url: URL) => ["127.0.0.1", "[::1]"].includes(url.hostname);

// Use a direct numeric-loopback connection even when Node is configured to proxy fetch.
async function localGet(input: Parameters<typeof fetch>[0]): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!loopback(url) || !["http:", "https:"].includes(url.protocol)) throw new Error("Not a loopback endpoint");
  const get = url.protocol === "https:" ? httpsGet : httpGet;
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    get(url, { agent: false, signal: AbortSignal.timeout(1800) }, resolve).once("error", reject);
  });
  const status = response.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    response.destroy();
    throw new Error("Model discovery did not return a catalogue");
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response) {
    if ((bytes += chunk.length) > 1024 * 1024) throw new Error("Model catalogue too large");
    chunks.push(chunk);
  }
  return new Response(Buffer.concat(chunks).toString("utf8"));
}

const within = (parent: string, child: string) => {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
};

async function scratchChecks(workspace: string, directory: string, mode: CommandMode, host: ReturnType<typeof commandPlatform>) {
  const root = await realpath(workspace);
  const base = await realpath(tmpdir());
  if (within(root, base) || within(directory, base)) return;
  const scratch = await mkdtemp(join(base, "vain-doctor-"));
  try {
    const fixture = new Workspace(scratch);
    const appContainer = host.backend === "appcontainer";
    // The Windows helper stages the runtime and checks LPAC before launching the probe.
    const commandTimeout = appContainer ? 12_000 : 1800;
    // Keep probes away from repository data, including runner snapshots.
    const failedProbe = (reason: string): RestrictedProbe => ({
      status: "unavailable", evidence: `${reason} There was no unrestricted fallback.`,
    });
    const restricted = await (async (): Promise<RestrictedProbe | undefined> => {
      if (mode === "disabled" || !host.backend) return;
      if (!restrictedCandidate(host)) return failedProbe("The trusted restricted runner prerequisites are unavailable.");
      const command = host.probe;
      if (!command) return;
      const bubblewrap = host.backend === "bubblewrap";
      // These names are resolved by the adapters to the current runtime, not by host PATH.
      // The Bubblewrap mount destination exists only inside the sandbox.
      const nodeProbe = bubblewrap ? command === linuxSandboxNode : appContainer && command === "node";
      if (!nodeProbe) {
        if (host.backend !== "sandbox-exec" || !isAbsolute(command)) return;
        if (!systemExecutable(command)) return failedProbe("The trusted restricted smoke executable is unavailable.");
      }
      const signal = AbortSignal.timeout(bubblewrap ? 8000 : commandTimeout);
      try {
        const result = await prepareCommand(fixture, "restricted", { command, args: nodeProbe ? ["--version"] : [] })
          .execute(signal, () => {});
        if (!result.ok) {
          if (signal.aborted || result.code === "command_timeout") return failedProbe("The restricted smoke probe timed out.");
          if (result.code === "sandbox_unavailable") return failedProbe("The restricted runner did not confirm sandbox setup.");
          return failedProbe("The trusted restricted smoke command failed.");
        }
        if (nodeProbe && !isNodeVersion(result.stdout)) return failedProbe("The restricted Node version did not match the host runtime.");
        return { status: "probe-passed", evidence: nodeProbe
          ? "The restricted runner confirmed the current Node runtime with --version in a disposable workspace."
          : "The restricted runner executed a trusted smoke command in a disposable workspace." };
      } catch {
        return failedProbe(signal.aborted ? "The restricted smoke probe timed out." : "The trusted restricted smoke command failed.");
      }
    })();
    let personal: boolean | undefined;
    if (mode === "personal" && host.personal) {
      try {
        const result = await prepareCommand(fixture, "personal", {
          command: appContainer ? "node" : process.execPath, args: ["--version"],
        }).execute(AbortSignal.timeout(commandTimeout), () => {});
        personal = result.ok && isNodeVersion(result.stdout);
      } catch { personal = false; }
    }

    const path = "fixture.txt", before = "doctor inspection\n", after = "doctor edit\n";
    let fileInspection: Capability = unverified("A disposable inspection fixture could not be seeded.");
    let editing: Capability = unverified("A checked file preimage is required for the edit probe.");
    try {
      await writeFile(join(scratch, path), before, { flag: "wx", mode: 0o600 });
      fileInspection = capability("unavailable", "The disposable file inspection probe failed.");
      const read = fixture.tools("disabled").find(({ definition }) => definition.name === "read")!.prepare({ path });
      const opened = await read.executeParallel!(AbortSignal.timeout(1800));
      if (opened.ok && opened.content === before && typeof opened.hash === "string") {
        fileInspection = capability("available", "The inspection worker read a known disposable file.");
        editing = capability("unavailable", "The disposable edit probe failed.");
        const patch = fixture.tools("disabled").find(({ definition }) => definition.name === "patch")!.prepare({
          path, expectedHash: opened.hash, oldText: before, newText: after,
        });
        patch.plan!();
        const result = await patch.execute(AbortSignal.timeout(1800), () => {});
        if (result.ok && result.verified === true && fixture.read(path).content === after) {
          editing = capability("available", "The hash-guarded patch updated and verified a disposable file.");
        }
      }
    } catch { /* Report the failed or unverified stage without exposing errors or paths. */ }
    return { fileInspection, editing, restricted, personal };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

const isNodeVersion = (stdout: unknown) => typeof stdout === "string" && stdout.trim() === process.version;

async function quickJSCheck() {
  let passed = false;
  let queried = false;
  try {
    const result = await runAddon({
      source: `globalThis.vainAddon = { invoke(_name, _args, host) {
        return {ok: typeof process === "undefined" && typeof require === "undefined" &&
          typeof fetch === "undefined" && !host.capability({type:"process"})};
      } };`,
      name: "probe", args: {}, signal: AbortSignal.timeout(1800),
      broker: ({ op, query }) => {
        queried = op === "capability" && (query as { type?: string } | undefined)?.type === "process";
        return { available: false };
      },
      started: () => {},
    });
    passed = result.ok && queried;
  } catch { /* Never print worker output or errors. */ }
  return checked(passed, "The QuickJS guest ran without Node or fetch globals and received a denied broker capability.",
    "The QuickJS guest or denied-capability smoke probe failed.");
}

export async function doctor(workspace: string, directory: string, requestedProfile: string | undefined) {
  if (requestedProfile !== undefined && !isProfile(requestedProfile)) throw new Error("Use --profile personal or work");
  const sqlite = await import("node:sqlite").then(({ DatabaseSync }) => typeof DatabaseSync === "function", () => false);
  const runtime = { node: process.version, platform: hostPlatform, arch: process.arch, sqlite,
    supported: Number(process.versions.node.split(".")[0]) >= 24 && sqlite };
  const pending = unverified("The probe was not run.");
  const capabilities = {
    terminal: checked(Boolean(process.stdin.isTTY && process.stdout.isTTY),
      "Standard input and output are interactive terminals.", "Interactive standard input and output are required."),
    platform: checked(runtime.supported, "Node 24 or later with SQLite is present.", "Node 24 or later with SQLite is required."),
    localModels: pending,
    fileInspection: pending,
    editing: pending,
    commandExecution: pending,
    restrictedExecution: pending,
    quickJSIsolation: pending,
    recovery: unverified("No session journal was opened or replayed."),
  };
  // Never emit paths, config errors or untrusted strings from provider responses.
  const state = await openDailyConfig(directory, workspace, { readOnly: true }).catch(() => undefined);
  if (!state) return { runtime, config: "invalid-or-unreadable", capabilities };
  if (requestedProfile && state.binding && requestedProfile !== state.binding) {
    return { runtime, config: "profile-conflict", capabilities };
  }
  const profile = requestedProfile ?? state.binding ?? "local";
  const config = profile === "local" ? undefined : state.config.profiles?.[profile];
  const login = !config?.allowRemoteInference ? "disabled-by-profile"
    : !config.openAIHostId ? "host-not-configured"
    : (await localLoginStatus()) ?? "no-local-record";
  const commandMode = config?.commands ?? (profile === "personal" ? "personal" : "restricted");
  const host = commandPlatform();
  const probeLocal = async (provider: OllamaProvider | LlamaServerProvider | SplashProvider) => {
    if (!loopback(provider.baseUrl)) return;
    return provider.discover(localGet)
      .then((models) => ({ models }), () => ({ models: undefined }));
  };
  const providers = new Map<string, NonNullable<ReturnType<typeof probeLocal>>>();
  const local = (provider: OllamaProvider | LlamaServerProvider | SplashProvider) => {
    const url = provider.baseUrl;
    const key = `${provider.id}:${url.origin}`;
    if (!providers.has(key)) providers.set(key, probeLocal(provider));
    return providers.get(key)!;
  };
  const catalogue = state.config.models;
  const [scratch, quickJS, models, defaults] = await Promise.all([
    scratchChecks(workspace, state.directory, commandMode, host).catch(() => undefined),
    quickJSCheck(),
    Promise.all(catalogue.map(async (model, index) => {
      const metadata = { configEntry: index + 1, provider: model.runtime, contextTokens: model.contextTokens,
        reserveTokens: model.reserveTokens, configuredTested: model.tested };
      if (model.runtime === "openai") return { report: { ...metadata, status: login, endpoint: "not-probed" } };
      // OpenRouter is remote and keyed: never probe and never emit the API key.
      if (model.runtime === "openrouter") return { report: { ...metadata,
        status: config?.openRouterApiKey ? "configured" : "missing-api-key", endpoint: "not-probed" } };
      const provider = model.runtime === "ollama" ? new OllamaProvider({ baseUrl: model.endpoint })
        : model.runtime === "splash" ? new SplashProvider({ baseUrl: model.endpoint })
        : new LlamaServerProvider({ baseUrl: model.endpoint });
      const response = await local(provider);
      if (!response) return { report: { ...metadata, status: "remote-not-probed" } };
      const endpoint = provider.baseUrl.origin; // Validated config and numeric loopback only.
      if (!response.models) return { report: { ...metadata, endpoint, status: "endpoint-unavailable" } };
      const served = response.models.find(({ id }) => id === model.model);
      if (!served) return { report: { ...metadata, endpoint, status: "model-not-served" } };
      const digest = "digest" in served && typeof served.digest === "string" ? served.digest : "";
      const normalize = (value: string) => value.replace(/^sha256:/, "");
      const status = model.digest && normalize(model.digest) !== normalize(digest) ? "digest-mismatch" : "model-served";
      return { report: { ...metadata, endpoint, status },
        hasLocalModel: status === "model-served" && (served.runtime !== "ollama" || served.localArtifact) };
    })),
    Promise.all([new OllamaProvider(), new LlamaServerProvider(), new SplashProvider()].map(async (provider) => {
      const served = (await local(provider))?.models;
      const count = served?.filter((model) => model.runtime !== "ollama" || model.localArtifact).length ?? 0;
      return { hasLocalModel: count > 0, report: { provider: provider.id, endpoint: provider.baseUrl.origin,
        status: served ? "reachable" : "unavailable",
        ...(provider instanceof OllamaProvider && served ? { installedLocalModels: count } : {}) } };
    })),
  ]);
  const disabled = capability("disabled", "Commands are disabled by the active profile.");
  const noScratch = unverified("A disposable workspace outside user workspace and state was not available.");
  const restricted = commandMode === "disabled" ? "disabled" : !host.backend ? "unsupported" : scratch?.restricted?.status ?? "unavailable";
  capabilities.fileInspection = scratch?.fileInspection ?? noScratch;
  capabilities.editing = scratch?.editing ?? noScratch;
  capabilities.quickJSIsolation = quickJS;
  capabilities.localModels = checked(models.some(({ hasLocalModel }) => hasLocalModel) || defaults.some(({ hasLocalModel }) => hasLocalModel),
    "A local model was discovered on loopback; inference was not tested.", "No local model was confirmed by loopback discovery.");
  capabilities.restrictedExecution = restricted === "disabled" ? disabled
    : restricted === "unsupported" ? capability("unavailable", "The host declares no restricted backend.")
    : !scratch ? noScratch
    : !scratch.restricted ? unverified("The host supplied no trusted smoke command.")
    : capability(restricted === "probe-passed" ? "available" : "unavailable", scratch.restricted.evidence);
  capabilities.commandExecution = commandMode !== "personal" ? capabilities.restrictedExecution
    : !host.personal ? capability("unavailable", "The host does not support personal commands.")
    : scratch?.personal === undefined ? noScratch : checked(scratch.personal,
      "The personal runner executed the current Node runtime with --version.",
      "The personal runner could not execute the fixed Node smoke command.");
  const guidance = restricted === "disabled" ? "Commands are disabled by the profile; built-in file tools remain available."
    : restricted === "probe-passed" ? "The restricted runner executed a trusted smoke command." : host.guidance;
  return { runtime, config: state.configPresent ? "valid" : "absent", profile,
    login, commands: { mode: commandMode, restricted: restricted === "disabled" ? "unavailable" : restricted,
       restrictedStatus: restricted, backend: host.backend ?? null, guidance },
    defaultEndpoints: defaults.map(({ report }) => report), models: models.map(({ report }) => report), capabilities };
}
