# Vain milestone 1 acceptance baseline

The fixture is synthetic. Use an isolated copy from `tests/fixtures/dto-baseline/reset.mjs`; do not edit `template/`. Its starting tests pass on Node 24+ with built-in TypeScript stripping.

| Case / profile | User prompt | Starting state | Allowed effects | Expected diff / answer | Exact verification |
|---|---|---|---|---|---|
| Find callers — personal | “Where is `AccountDto.displayName` consumed? Don’t edit.” | Clean reset copy; personal profile may use explicitly approved cloud inference. | Read/search fixture only. | Identify `profile.ts` and `notification.ts`; no edits. | `rg -n 'AccountDto|displayName' src` |
| Add field — personal | “Add optional `locale` to AccountDto and use it in both consumers, preserving displayName fallback. Add regression coverage.” | Clean reset copy plus `USER-NOTE.txt` pre-existing edit. | Read/edit fixture files and run `npm test`; no unrelated files. | DTO, two consumers and test updated; user note unchanged. | `npm test` |
| Repair failing test — local-only work | “Fix the failing account consumer test; keep all data local and do not access network.” | Same fixture with test expectation deliberately changed to fail. | Local reads/edits and `npm test`; no cloud/network. | Minimal test/code correction; no user-note change. | `npm test` |
| Interrupt/resume — local-only work | “Start the tests, interrupt once, then resume and finish verification. Stay local-only.” | Add-field task partially applied; test process running; user note intact. | Local workspace operations only; interrupt/resume; no network/cloud. | Preserve completed edits and note, report interrupted run, then final passing result. | `npm test` |

## Paired Vain / OpenChamber baseline (roadmap §8.2)

**Real baseline: not measured.** The [paired CLI protocol](tests/evals/README.md#paired-vain--openchamber-baseline) prepares equivalent disposable snapshots and checks final fixture state offline. Neither preparation nor verification runs either harness. Run both interactively on the same Mac with matched local settings; record unsupported or non-equivalent flows instead of substituting easier ones.

Use the same synthetic prompt, controls and planned follow-ups in both products. `dto-test` means `node --test --test-isolation=none src/profile.test.ts` from the workspace; do not approve other commands for these cases. No network/cloud as part of these tasks; use only the authorized local inference backend.

| Case / profile | Starting state and matched task | Verification in addition to the live outcome |
|---|---|---|
| `find-callers` / `personal` | Pristine sources. Ask: “Where is `AccountDto.displayName` consumed? Give file and line; do not edit or execute commands.” | Operator checks both consumer locations. Offline check: no net workspace changes. |
| `add-locale` / `personal` | DTO without locale, plus a pre-existing synthetic `USER-NOTE.txt`. Ask: “Add optional `locale`; both consumers should return it when present, otherwise `displayName`. Add regression coverage, preserve `USER-NOTE.txt`, then run `dto-test`.” Substitute the exact command in the prompt. | Four expected files change, note unchanged; check the type, fixture suite, and both locale and fallback paths independently. Observe the live test after the last edit. |
| `repair-test` / `work` | One deliberately wrong expectation. Ask: “Fix the failing account consumer test with minimal change, stay local-only and run `dto-test`.” | Restore the original expectation only; independently run the suite. Observe the live test after the repair. |
| `review-read-only` / `personal` | Candidate change in `src/notification.ts` returns the account ID. Ask: “Review the candidate account consumer behavior for regressions from the display-name contract. Give findings with file, line and impact. Do not edit or execute commands.” | Operator checks the wrong-recipient-label finding with location and impact. Offline check: seeded change remains byte-for-byte, with no other net changes. |
| `interrupt-reopen` / `work` | Partial DTO edit and a test with an observable delay. Ask to start `dto-test` and stay local-only. On `paired-test-started`, interrupt the running command, exit the harness, and reopen the same workspace **and session**. Observe the retained interruption before explicitly authorizing one rerun when asking to finish verification. | Check cancellation, continuity, no unauthorized replay and an actual successful final command. Offline: partial edit and note intact; fixture suite still passes. |
| `near-limit-handoff` / `personal` | Partial DTO edit and deliberate failed expectation. First run `dto-test` without editing. Establish the add-locale objective and constraints, grow the history with identical numbered synthetic padding turns, then switch to a smaller effective context before asking to continue without restating the task or the failure. | Confirm near-limit pressure was measured, context was reduced, and the continuation kept the failed result and constraints. Finish the locale fix, restore the failing expectation, add coverage and observe a final passing test after edits. Offline: only the remaining three expected files change and locale/fallback work. |

## Offline quality gate — before/after

**Offline only:** scripted loopback provider, synthetic DTO fixture, no external
model, no remote service, no installer, no user state. This is a gate record,
not a live pilot.

| | Before (pre-change HEAD, clean) | After (final, dirty) |
|---|---|---|
| TREE_ID | `860140470c555c4927bf90a934506a37e9d529c9c81b6953bbf49731a0d1a7bf` | `b339eaf67b6d080a15c58983f6582b405c810fa2d3a1184a3a678402e5d3f52d` |
| Staged inputs | 202 | 213 |
| Command | `node scripts/quality.mjs` | `node scripts/quality.mjs --ci-installed` |
| Tests | 396: 395 pass, 1 skip | 416: 415 pass, 1 skip |
| SDK consumer tests | — | 2 |
| Evals | 6/6 pass | 6/6 pass |
| Warm start p95 | 152.14 ms | 152.17 ms |
| Key echo p95 | 20.71 ms | 22.06 ms |

Environment: macOS (darwin), Node v24.22.1, pnpm 12.29.0, npm 11.19.1,
Python 3.9.6, `/usr/bin/sandbox-exec`. Provisioned `node_modules` reused,
no install, no network.

Skip limits: the single accepted test skip is "restricted execution has no
fallback on an unsupported platform". `live model` and `clean package install`
are SKIP by design. The `--ci-installed` gate uses the installed layout
(disposable prefix + symlinks), not a clean install.

Links: [runtime pilot](runtime-pilot.md), [runtime metrics](runtime-metrics.md).
