# Vain milestone 1 acceptance baseline

The fixture is synthetic. Use an isolated copy from `tests/fixtures/dto-baseline/reset.mjs`; do not edit `template/`. Its starting tests pass on Node 24+ with built-in TypeScript stripping.

| Case / profile | User prompt | Starting state | Allowed effects | Expected diff / answer | Exact verification |
|---|---|---|---|---|---|
| Find callers — personal | “Where is `AccountDto.displayName` consumed? Don’t edit.” | Clean reset copy; personal profile may use explicitly approved cloud inference. | Read/search fixture only. | Identify `profile.ts` and `notification.ts`; no edits. | `rg -n 'AccountDto|displayName' src` |
| Add field — personal | “Add optional `locale` to AccountDto and use it in both consumers, preserving displayName fallback. Add regression coverage.” | Clean reset copy plus `USER-NOTE.txt` pre-existing edit. | Read/edit fixture files and run `npm test`; no unrelated files. | DTO, two consumers and test updated; user note unchanged. | `npm test` |
| Repair failing test — local-only work | “Fix the failing account consumer test; keep all data local and do not access network.” | Same fixture with test expectation deliberately changed to fail. | Local reads/edits and `npm test`; no cloud/network. | Minimal test/code correction; no user-note change. | `npm test` |
| Interrupt/resume — local-only work | “Start the tests, interrupt once, then resume and finish verification. Stay local-only.” | Add-field task partially applied; test process running; user note intact. | Local workspace operations only; interrupt/resume; no network/cloud. | Preserve completed edits and note, report interrupted run, then final passing result. | `npm test` |

## OpenChamber measurement procedure

Pending until a same-machine interactive run is performed. For each row: create a fresh copy with `node tests/fixtures/dto-baseline/reset.mjs`; record start/end monotonic timestamps, exact prompt, model/profile, every correction, final `npm test` output, and `diff -ru` against a pristine reset copy. Repeat each case on matched snapshots; report elapsed time to verified completion, correction count, and unintended paths. For interrupt/resume, interrupt the actual test subprocess, exit OpenChamber, reopen the same working copy/session, resume, and record both command outcomes. A usable baseline requires this Node fixture test command and a confirmed OpenChamber interactive session on this Mac.
