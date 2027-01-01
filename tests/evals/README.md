# Offline coding evals

Run `pnpm run eval` from the repository root. This builds Vain and exercises
its real application, tools and SQLite store with the in-process scripted
provider. Each case uses a private copy of the synthetic DTO fixture and a
temporary database outside that workspace. No live models, PTY, Git or service
configuration are needed.

A dated snapshot of the 2026-12-29 offline evidence (preflight fingerprints,
empty comparison and focused coverage) is kept in the
[offline baseline reference](offline-baseline.md).

| Case | Profile | Evidence |
|---|---|---|
| `find-callers` | `personal` | Search and final answer identify both consumers; no edits or commands |
| `add-locale` | `personal` | Exactly four expected files change; tests run after the edits; independent assertions cover locale and fallback |
| `repair-test` | `work` | Only the test preimage is repaired; the restricted test and independent verification pass |
| `interrupt-reopen` | `work` | Cancel a running restricted process, reopen its SQLite session and verify with a fresh turn; no file changes |
| `recover-exploratory-read` | `personal` | Record a missing guess, find positive evidence elsewhere, and complete without changing files |
| `stop-stagnant-inspections` | `personal` | Stop a repeated read loop, reject a tool call in the text-only final round, and record a factual partial outcome |

These are deterministic versions of the [acceptance matrix](../../acceptance-matrix.md),
not live acceptance results. Commands use an explicitly matched `node --test`
invocation instead of `npm test`. The interruption case cancels a supervised,
slow fixture command, then runs the real fixture tests. It checks continuation
of the same conversation, not crash recovery of the same turn.

The Milestone 1 fixture coverage also includes cases outside this report:

| Plan scenarios | Automated evidence |
|---|---|
| E01–E05, E15: read, locate, edit, verify and preserve user work | DTO round-trip and exact-file checks in the coding-loop suite, eval cases and CLI PTY replay |
| E06–E07: missing paths and invalid arguments | Exploratory recovery eval and coding-loop/tool-recovery tests; a path named in the request remains blocking |
| E08, E14: sandbox and denied operations | Coding-loop tests verify actual restricted macOS execution, a denied write and no unrestricted fallback on unsupported platforms |
| E09–E10: loops and productive work over three minutes | Repeated and alternating inspections, meaningful stream activity and a 210-second run on a controlled clock |
| E11–E13: interruption, context pressure and cancellation | SQLite resume/fault injection, handoff/compaction, hung inference and process-group cleanup tests |

To save a baseline, build first with `pnpm run build`, then redirect the direct
runner's JSON to a file outside the workspace: `node tests/evals/run.mjs > baseline.json`.
Run again and compare the two JSON files on the same supported platform. The
default report omits timestamps, durations, temporary paths and generated IDs.
Add `--timings` to include elapsed milliseconds from turn submission through
verification (including reopening for the interrupt case); do not use that mode
for byte-for-byte comparison.

Each case reports its checks, unexpected paths, turn outcomes and approvals.
The scripted scenarios do not accept corrective prompts; the planned follow-up
is counted separately. A failed check or an exception exits with status 1 after
the remaining cases run. Exceptions appear as `case_execution_error` without
raw exception text. Unsupported command
profiles are explicitly skipped, never run without the required sandbox, and
do not count as passes. `pnpm test` also checks report repeatability and injects
an unexpected write to verify that an apparently successful turn can fail evaluation.

These results measure harness regressions, not model quality or a comparison
with OpenChamber. The live cutover remains a separate milestone.

## Context builder benchmark

Build the before and after revisions separately with `pnpm run build`. Keep the
artifacts in their respective checkouts (the module reads its package assets
relative to the build). From the checkout containing this benchmark, run the
same script against both modules with Node 24+:

```bash
node tests/evals/context-benchmark.mjs "$BEFORE/build/core/session-context.js" 7
node tests/evals/context-benchmark.mjs "$AFTER/build/core/session-context.js" 7
```

Use the same Node version, hardware and package version. Each process runs two
warm-ups per case, then reports individual samples and the median for a wide
history, 16K and 8K compaction, and further compaction after reopening a 16K
checkpoint. Compare fingerprints, estimates and evidence before timings:
fingerprints cover the entire serialized result, including the request and
checkpoint. Fixtures are deterministic and synthetic; timings are diagnostic,
not pass/fail criteria. No provider or database is used.

Focused checks after building: `node --test tests/context-performance.test.mjs`.

## Milestone 3: live calibration

The scripted suite and the offline PTY replay are regression gates, not evidence
of real-model task success. With explicit authorization, use a single already
installed local Ollama model and the synthetic DTO fixture:

```bash
python3 tests/terminal-replay.py build/terminal/cli.js \
  --temp-dir "$APPROVED_TEMP_DIR" --live "$LOCAL_MODEL" --live-only --wire-summary
```

Run serially via OpenChamber. Record provider/model version, effective context,
route, success, command exit, unintended paths, time to first output and total
verification time for each repetition. Keep settings fixed when comparing runs.
Do not install models, change provider configuration, transmit project code or
use a cloud backend as part of this run. Keep defaults unchanged until repeated
live measurements justify tuning.

## Paired Vain / OpenChamber baseline

The [acceptance matrix](../../acceptance-matrix.md#paired-vain--openchamber-baseline-roadmap-82)
defines the six matched workloads. The CLI needs Node 24+, no build,
dependencies, Git, real config, or provider. The CLI does **not** operate the
harnesses or collect live data automatically. There are no real paired samples
in the repository.

### Prepare and check offline

Use a private parent directory outside the repository for the snapshots and
operator files (`$APPROVED_TEMP_DIR` below). Run the following for each case and
repetition; `prepare` always creates a fresh `paired-dto-*` directory. Set
`$PAIR_DIR` to the `directory` in its output; open only the product's own
subdirectory in that product. Keep model logs and session databases outside
the fixture.

```bash
node tests/evals/paired.mjs prepare add-locale "$APPROVED_TEMP_DIR"
node tests/evals/paired.mjs verify add-locale vain "$PAIR_DIR" --before
node tests/evals/paired.mjs verify add-locale openchamber "$PAIR_DIR" --before
```

Only a passing `--before` confirms the starting fingerprint. Save the `fixture`
value in each observation from its own preflight. After each attempt:

```bash
node tests/evals/paired.mjs verify add-locale vain "$PAIR_DIR" --run-tests > "$PAIR_DIR/vain-verification.json"
node tests/evals/paired.mjs verify add-locale openchamber "$PAIR_DIR" --run-tests > "$PAIR_DIR/openchamber-verification.json"
```

Without `--run-tests`, edit/repair/interruption/handoff cannot get an offline
pass. Read-only cases do not run any code, even with that flag. `--run-tests`
is explicit opt-in to execute the **fixture's edited TypeScript as the current
user**: personally inspect the files first and use a disposable, isolated
environment as appropriate. The verifier uses fixed Node invocations, never
runs `npm` or package hooks, rejects unexpected changes before executing, and
discards subprocess output. **It is not a sandbox.** If safe execution is not
possible, omit the flag and report `not-tested`. The verifier checks the net
workspace state (not transient writes), required files, the synthetic user
note, a nonempty passing fixture suite with no skipped or TODO tests, and
independent locale and fallback behavior where applicable. It also checks
that the edited suite fails when
both consumers are reverted in a throwaway copy. It does not check the truth of interactive answers,
operations, or timings. Unexpected known fixture paths are named; other paths
are counted by unexpected directory entry without reading or reporting their
names or contents.

### Observe and compare real attempts

1. Select the number of repetitions before starting. Run serially on one Mac
   with one already installed local model. Use the same task inputs, model
   revision, effective context and equivalent sampling, tools, grants,
   restrictions and approval policy. Map `personal` and local-only `work` to
   equivalent controls, not merely similarly named profiles. Do not relax
   controls to obtain a sample. Record `equivalentSettings: false` for known
   deviations, `null` if unknown. Alternate which product goes first if
   practical and keep the warm-up policy fixed.
2. Record the actual Vain and OpenChamber versions, and the Vain tree identifier
   (plain lowercase 64 hex from the quality gate for the exact build under
   evaluation). Use an opaque 64-hex machine ID (no hostname/serial) and a
   64-hex settings fingerprint of a private, sanitized settings manifest
   (no creds, endpoint URLs or prompts). Use consistent safe aliases for
   `provider`, `model`, and `modelRevision`. Record actual token limits, not
   catalog maxima. In `near-limit-handoff`, use the same padding sequence and
   maximum on both sides; record the source and destination token limits.
   Before switching, aim for at least 80% of the destination's usable input
   budget (less the response reserve). Note the measurement method in the
   private settings manifest. Do not count this milestone as observed without
   evidence of pressure; mark unknown or unsupported when it cannot be
   established. Estimation is not provider token usage.
3. Use a monotonic timer from the initial prompt to observed verifiable
   completion (include approved follow-ups and reopening; exclude the later
   offline verifier). Leave `elapsedToVerificationMs` null if no verified
   endpoint was reached. Count corrective interventions beyond the fixed
   protocol, approvals granted and denials separately. Record `commands` in
   order with the fixed ID `dto-test`, `result` (`exited`, `cancelled` or
   `unknown`), and `exitCode` (integer only for `exited`, otherwise null). Use
   `[]` for an observed absence of commands, not for missing evidence.
   Additional/disallowed effects must set `onlyAllowedEffects: false`;
   do not include arbitrary command strings. Confirm live test evidence and the
   other `observations` yourself; use null for unknowns, false for observed
   failures. An offline pass never substitutes for live evidence.
4. Generate a blank observation for each product and repetition. Fill it
   locally, choosing an `outcome`: `completed`, `failed`, `blocked`,
   `interrupted`, or `unsupported`. Use only the fields in the template:
   no raw answers, paths, prompts, diffs, log lines, code or credentials in
   identifiers or anywhere else. Keep any local raw operator records private,
   optional and out of Git. The CLI cannot detect a secret deliberately
   entered as a label or corroborate an operator observation. Append **every**
   attempt, including failures; do not overwrite or replace an attempt with a
   successful retry. If offline verification could not be collected, omit the
   second argument to `capture` so the absence is reported.

```bash
node tests/evals/paired.mjs template add-locale vain 1 > "$PAIR_DIR/vain-observation.json"
node tests/evals/paired.mjs template add-locale openchamber 1 > "$PAIR_DIR/openchamber-observation.json"
# After filling both observation files from actual interactive attempts:
node tests/evals/paired.mjs capture "$PAIR_DIR/vain-observation.json" "$PAIR_DIR/vain-verification.json" >> "$LEDGER"
node tests/evals/paired.mjs capture "$PAIR_DIR/openchamber-observation.json" "$PAIR_DIR/openchamber-verification.json" >> "$LEDGER"
# $LEDGER and the report also live outside the repo. Use the preselected count.
node tests/evals/paired.mjs compare "$REPETITIONS" "$LEDGER" > "$REPORT"
```

Initialize a separate ledger per campaign. Comparison enumerates the planned
slots for all six cases (including wholly missing pairs), retains duplicates
and failed attempts, and flags invalid records, mismatched conditions or changes
of machine, harness version or Vain tree across the campaign.
`comparable` describes metadata/evidence availability, not success; a failure
can be a comparable result. Totals include all valid recorded attempts,
including invalid pairings, and are not matched-effect estimates. Unsupported
attempts and those with incomplete evidence (including an unknown command
outcome before a later passing command) are not comparable. `compare` returns
0 only for a complete comparable set with verified success on both sides, 1
for missing, mismatched, invalid or unsuccessful samples, and 2 for CLI/input
file errors. `verify` returns 1 for `fail` or `not-tested`; `capture` accepts
valid failure records. Review safety failures separately and stop the pilot
as prescribed in the roadmap.

Focused source tests: `node --test tests/paired-baseline.test.mjs`.
