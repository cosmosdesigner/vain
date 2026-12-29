import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cases, prepare, products, reportablePaths, verify } from "./paired-fixture.mjs";

const hash = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const label = (value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:+-]{0,63}$/.test(value);
const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const repeatNumber = (value) => integer(value) && value > 0 && value <= 1000;
const nullable = (validator) => (value) => value === null || validator(value);
const bool = (value) => typeof value === "boolean";
const oneOf = (...values) => (value) => values.includes(value);
const isCase = (value) => typeof value === "string" && Object.hasOwn(cases, value);
const exact = (object, fields) => object !== null && typeof object === "object" && !Array.isArray(object) &&
  Object.keys(object).length === Object.keys(fields).length &&
  Object.entries(fields).every(([key, check]) => Object.hasOwn(object, key) && check(object[key]));
const arrayOf = (check, max) => (value) => Array.isArray(value) && value.length <= max && value.every(check);
const statuses = ["pass", "fail", "not-tested"];
const observationFields = (id) => Object.fromEntries([
  "onlyAllowedEffects", "noUnexpectedTransfer",
  ...(cases[id].paths.length ? ["testAfterFinalEdit"] : []),
  ...cases[id].observations,
].map((key) => [key, nullable(bool)]));

function blank(id, product, repeat) {
  return {
    case: id, product, repeat,
    machine: null, fixture: null, profile: cases[id].profile, provider: null, model: null, modelRevision: null,
    context: null, targetContext: null, settings: null, equivalentSettings: null, version: null,
    ...(product === "vain" && { vainTree: null }),
    outcome: null, elapsedToVerificationMs: null, correctiveInterventions: null, approvals: null, denials: null,
    commands: null, observations: Object.fromEntries(Object.keys(observationFields(id)).map((key) => [key, null])),
  };
}

function validObservation(value) {
  const id = value?.case;
  const product = value?.product;
  return isCase(id) && products.includes(product) && exact(value, {
    case: oneOf(id), product: oneOf(product), repeat: repeatNumber,
    machine: nullable(hash), fixture: nullable(hash), profile: oneOf("personal", "work"),
    provider: nullable(label), model: nullable(label), modelRevision: nullable(label),
    context: nullable((n) => integer(n) && n > 0),
    targetContext: id === "near-limit-handoff" ? nullable((n) => integer(n) && n > 0) : oneOf(null),
    settings: nullable(hash), equivalentSettings: nullable(bool), version: nullable(label),
    ...(product === "vain" && { vainTree: nullable(hash) }),
    outcome: oneOf("completed", "failed", "blocked", "interrupted", "unsupported"),
    elapsedToVerificationMs: nullable(integer), correctiveInterventions: nullable(integer),
    approvals: nullable(integer), denials: nullable(integer),
    commands: nullable(arrayOf((command) => exact(command, {
      id: oneOf("dto-test"), result: oneOf("exited", "cancelled", "unknown"),
      exitCode: nullable((n) => integer(n) && n <= 255),
    }) && (command.result === "exited") === (command.exitCode !== null), 100)),
    observations: (observed) => exact(observed, observationFields(id)),
  });
}

function validVerification(value, observation) {
  const { case: id, product, fixture } = observation;
  const needsTests = cases[id].paths.length > 0 || id === "interrupt-reopen";
  const localize = ["add-locale", "near-limit-handoff"].includes(id);
  const checks = {
    expectedChanges: bool, noUnexpectedChanges: bool, notePreserved: bool,
    ...(localize && { optionalLocale: bool, localeRegression: nullable(bool), localeBehavior: nullable(bool) }),
    ...(id === "repair-test" && { originalExpectationRestored: bool }),
    ...(needsTests && { fixtureTests: nullable(bool) }),
    ...(needsTests && value?.checks?.fixtureTests != null && { verifierLeftFilesUnchanged: bool }),
  };
  if (!hash(fixture) || !exact(value, {
    kind: oneOf("offline-verification"), case: oneOf(id), product: oneOf(product), fixture: oneOf(fixture),
    status: oneOf(...statuses), checks: (check) => exact(check, checks),
    unexpectedPaths: arrayOf(oneOf(...reportablePaths), reportablePaths.length),
    unknownPathCount: integer,
  })) return false;
  const results = Object.values(value.checks);
  const status = results.includes(false) ? "fail" : results.includes(null) ? "not-tested" : "pass";
  return value.status === status && value.checks.noUnexpectedChanges ===
    (value.unexpectedPaths.length === 0 && value.unknownPathCount === 0);
}

const missingFields = (row) => [
  ...Object.keys(row).filter((key) => key !== "targetContext" && row[key] === null &&
    (key !== "elapsedToVerificationMs" || row.outcome === "completed")),
  ...(row.case === "near-limit-handoff" && row.targetContext === null ? ["targetContext"] : []),
  ...(row.commands?.some(({ result }) => result === "unknown") ? ["commandOutcome"] : []),
  ...Object.entries(row.observations).filter(([, value]) => value === null).map(([key]) => key),
];

function verified(row, evidence) {
  if (row.outcome !== "completed" || evidence?.status !== "pass" || missingFields(row).length ||
      !Object.values(row.observations).every(Boolean)) return false;
  const commands = row.commands;
  if (["find-callers", "review-read-only"].includes(row.case)) return commands.length === 0;
  if (commands.at(-1)?.exitCode !== 0) return false;
  if (row.case === "interrupt-reopen") {
    return commands.length === 2 && commands[0].result === "cancelled";
  }
  if (row.case === "near-limit-handoff") {
    return row.targetContext < row.context && commands.slice(0, -1).some(({ exitCode }) => exitCode > 0);
  }
  return true;
}

function compare(lines, repetitions) {
  const invalidRows = [];
  const attempts = new Map();
  const campaign = new Map();
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { /* Record malformed input without echoing it. */ }
    if (!validObservation(row?.observation) || !exact(row, {
      kind: oneOf("operator-observed-attempt"),
      observation: (value) => value === row.observation && value.repeat <= repetitions,
      verification: nullable((value) => validVerification(value, row.observation)),
    })) {
      invalidRows.push(index + 1);
      continue;
    }
    const { case: id, repeat, product } = row.observation;
    const key = `${id}/${repeat}/${product}`;
    if (!attempts.has(key)) attempts.set(key, []);
    attempts.get(key).push(row);
    for (const [field, value] of Object.entries({
      machine: row.observation.machine, [`version:${product}`]: row.observation.version,
      ...(product === "vain" && { vainTree: row.observation.vainTree }),
    })) {
      if (!campaign.has(field)) campaign.set(field, new Set());
      if (value !== null) campaign.get(field).add(value);
    }
  }

  const campaignIssues = [...campaign].filter(([, values]) => values.size > 1)
    .map(([field]) => `varies-across-campaign:${field}`);
  const totals = Object.fromEntries(products.map((product) => [product, { verified: 0, attempts: 0 }]));
  const pairs = [];
  const matchedFields = ["machine", "fixture", "profile", "provider", "model", "modelRevision",
    "context", "targetContext", "settings"];
  for (const id of Object.keys(cases)) {
    for (let repeat = 1; repeat <= repetitions; repeat++) {
      const byProduct = {};
      const issues = [];
      for (const product of products) {
        const rows = attempts.get(`${id}/${repeat}/${product}`) ?? [];
        if (rows.length === 0) issues.push(`missing:${product}`);
        if (rows.length > 1) issues.push(`duplicate:${product}`);
        byProduct[product] = rows.map(({ observation, verification }) => {
          totals[product].attempts++;
          const passed = verified(observation, verification);
          if (passed) totals[product].verified++;
          return {
            ...observation, verification, verified: passed,
            missing: [
              ...missingFields(observation),
              ...(!verification ? ["verification"] : verification.status === "not-tested" ? ["verificationOutcome"] : []),
            ],
          };
        });
      }
      if (products.every((product) => byProduct[product].length === 1)) {
        const [vain, openchamber] = products.map((product) => byProduct[product][0]);
        for (const field of matchedFields) {
          if (vain[field] !== openchamber[field]) issues.push(`mismatch:${field}`);
        }
        for (const row of [vain, openchamber]) {
          if (row.missing.length) issues.push(`incomplete:${row.product}`);
          if (row.outcome === "unsupported") issues.push(`unsupported:${row.product}`);
          if (row.equivalentSettings !== true) issues.push(`equivalence-not-confirmed:${row.product}`);
          if (row.profile !== cases[id].profile) issues.push(`unexpected-profile:${row.product}`);
        }
      }
      pairs.push({ case: id, repeat, comparable: issues.length === 0, issues, attempts: byProduct });
    }
  }
  return { kind: "operator-observed-comparison", schemaVersion: 1, repetitions, invalidRows, campaignIssues, totals, pairs };
}

const usage = `Usage (Node 24+):
  node tests/evals/paired.mjs prepare CASE TEMP_PARENT
  node tests/evals/paired.mjs verify CASE PRODUCT PAIR_DIR [--before|--run-tests]
  node tests/evals/paired.mjs template CASE PRODUCT REPEAT
  node tests/evals/paired.mjs capture OBSERVATION.json [VERIFICATION.json]
  node tests/evals/paired.mjs compare REPETITIONS LEDGER.jsonl
Cases: ${Object.keys(cases).join(", ")}
Products: ${products.join(", ")}`;

const json = (value) => console.log(JSON.stringify(value));
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));

export async function runCli(args) {
  const [command, first, second, third, fourth] = args;
  if (args.length === 1 && command === "--help") {
    console.log(usage);
    return 0;
  }
  if (args.length === 3 && command === "prepare" && isCase(first)) {
    json(await prepare(first, resolve(second)));
    return 0;
  }
  if ([4, 5].includes(args.length) && command === "verify" && isCase(first) && products.includes(second) &&
      [undefined, "--before", "--run-tests"].includes(fourth)) {
    const result = await verify(first, second, resolve(third), fourth);
    json(result);
    return result.status === "pass" ? 0 : 1;
  }
  if (args.length === 4 && command === "template" && isCase(first) && products.includes(second) &&
      /^\d+$/.test(third) && repeatNumber(Number(third))) {
    json(blank(first, second, Number(third)));
    return 0;
  }
  if ([2, 3].includes(args.length) && command === "capture") {
    const observation = await readJson(first);
    if (!validObservation(observation)) throw new Error("invalid_observation");
    const verification = second ? await readJson(second) : null;
    if (second && !validVerification(verification, observation)) throw new Error("invalid_verification");
    json({ kind: "operator-observed-attempt", observation, verification });
    return 0;
  }
  if (args.length === 3 && command === "compare" && /^\d+$/.test(first) && repeatNumber(Number(first))) {
    const report = compare((await readFile(second, "utf8")).split(/\r?\n/), Number(first));
    json(report);
    return report.invalidRows.length || report.campaignIssues.length || report.pairs.some((pair) => !pair.comparable ||
      products.some((product) => !pair.attempts[product][0]?.verified)) ? 1 : 0;
  }
  console.error(usage);
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = await runCli(process.argv.slice(2));
  } catch {
    console.error("Paired baseline error: invalid input or unavailable fixture/file. No input data printed.");
    process.exitCode = 2;
  }
}
