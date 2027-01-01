import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const defaultSamples = 30;
const maxSamples = 100;
const timeoutMs = 5000;
const maxOutputBytes = 32 * 1024;
const usage = `Usage: node scripts/offline-baseline.mjs [--samples 1-${maxSamples}]
Measure the built CLI's --help path (${defaultSamples} samples by default); run pnpm run build first.`;

function main() {
  let samples;
  try {
    const { values } = parseArgs({ options: {
      samples: { type: "string", default: String(defaultSamples) }, help: { type: "boolean", short: "h" },
    } });
    if (values.help) {
      console.log(usage);
      return;
    }
    if (!/^[1-9]\d*$/.test(values.samples) || Number(values.samples) > maxSamples) throw new Error();
    samples = Number(values.samples);
  } catch {
    console.error(usage);
    process.exitCode = 2;
    return;
  }

  const root = new URL("../", import.meta.url);
  const cli = fileURLToPath(new URL("build/terminal/cli.js", root));
  const { version } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  const durations = [];
  let failure = existsSync(cli) ? null : "missing-build";
  let attempted = 0;
  while (failure === null && attempted < samples) {
    attempted++;
    const start = performance.now();
    const child = spawnSync(process.execPath, [cli, "--help"], {
      cwd: root,
      // Do not pass through HOME, provider configuration, NODE_OPTIONS or cache paths.
      env: { NODE_DISABLE_COMPILE_CACHE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8", timeout: timeoutMs, maxBuffer: maxOutputBytes, killSignal: "SIGKILL", windowsHide: true,
    });
    const elapsed = performance.now() - start;
    if (child.error) failure = child.error.code === "ETIMEDOUT" ? "timeout" : "spawn-or-output-error";
    else if (child.status !== 0) failure = "nonzero-or-signal";
    else if (!child.stdout.startsWith("Usage: vain ") || child.stderr !== "") failure = "unexpected-help-output";
    else durations.push(elapsed);
  }

  const sorted = durations.toSorted((a, b) => a - b);
  const round = (ms) => Number(ms.toFixed(2));
  const percentile = (fraction) => round(sorted[Math.ceil(sorted.length * fraction) - 1]);
  const report = {
    schemaVersion: 1,
    projectVersion: version,
    runtime: { node: process.versions.node, v8: process.versions.v8, uv: process.versions.uv,
      platform: process.platform, arch: process.arch },
    measurement: "CLI --help: wall-clock spawn through process exit and captured output",
    requestedSamples: samples,
    attemptedSamples: attempted,
    completedSamples: durations.length,
    failure,
    limits: {
      maxSamples, timeoutMsPerSample: timeoutMs, maxOutputBytesPerStream: maxOutputBytes,
      warmupSamples: 0, filesystemCachesReset: false, compileCacheEnabled: false,
      scope: "Serial child processes; no TUI, state directory, providers, evals or model-quality evidence.",
    },
    timingsMs: sorted.length ? {
      min: round(sorted[0]), p50: percentile(0.5), p95: percentile(0.95), max: round(sorted.at(-1)),
      samples: durations.map(round),
    } : null,
  };
  console.log(JSON.stringify(report, null, 2));
  if (failure !== null) process.exitCode = 1;
}

main();
