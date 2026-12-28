# Offline coding evals

Run `pnpm run eval` from the repository root. This builds Vain and exercises
its real application, tools and SQLite store with the in-process scripted
provider. Each case uses a private copy of the synthetic DTO fixture and a
temporary database outside that workspace. No live models, PTY, Git or service
configuration are needed.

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
