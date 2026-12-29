# Offline baseline reference — 2026-12-29

Offline reference only. All results below were produced on 2026-12-29 with the
scripted provider and the synthetic DTO fixture. No live models, hosted runs or
remote services were involved; the only measured timings are the offline PTY
smoke/replay metrics recorded in the gate section.

## Fixture fingerprint preflight

`paired.mjs verify` preflight ran for six cases against both products (Vain and
OpenChamber): 12 checks, all `pass`. Within each case the fixture fingerprint
is identical for the two products.

| Case | Fixture fingerprint (both products) | Preflight status |
|---|---|---|
| `add-locale` | `79b7efcb4bf72eba8605117ead045749ebd83ae9b4a0a863346fe132f3b500de` | pass / pass |
| `find-callers` | `79b7efcb4bf72eba8605117ead045749ebd83ae9b4a0a863346fe132f3b500de` | pass / pass |
| `interrupt-reopen` | `5643ff9c0c3b8b8573ed955a19e57561a1c83ea245551a1bca3055a5a11d1308` | pass / pass |
| `near-limit-handoff` | `4c067b85e9846f54c6e79df88d72a0081090b84159de54fa15f0b37049898674` | pass / pass |
| `repair-test` | `a1987bb14f105e5c85a630982b605a403857feebe19400d81d9d10832ec3c58c` | pass / pass |
| `review-read-only` | `ad17688b50a852062c38b7f88179c7af27fa44e81b53d153d6cb29dc0af5a93f` | pass / pass |

Note: `add-locale` and `find-callers` share the same fixture fingerprint; this
is the recorded evidence, not a duplicate entry.

## Comparison run

The recorded comparison (`compare-empty.json`, one repetition) has no invalid
rows and no campaign issues, and both sides report zero attempts (verified 0,
attempts 0). All six planned pairs are marked not comparable with missing
evidence on both products. **No live pairs were recorded.**

## Focused coverage

```bash
node --experimental-test-coverage \
  --test-coverage-include='build/core/*.js' \
  --test tests/sessions.test.mjs tests/coding-loop.test.mjs \
        tests/daily-interface.test.mjs tests/providers.test.mjs
```

109 tests: 108 pass, 1 skipped, 0 fail. Coverage is reported for the selected
compiled core modules only:

| Module | Line % | Branch % | Funcs % |
|---|---|---|---|
| `call-order.js` | 100.00 | 83.33 | 100.00 |
| `coding-turn.js` | 98.37 | 95.35 | 95.52 |
| `continuation.js` | 68.63 | 77.78 | 100.00 |
| `execution-budget.js` | 100.00 | 100.00 | 100.00 |
| `knowledge.js` | 33.33 | 100.00 | 33.33 |
| `manual.js` | 60.23 | 67.86 | 55.56 |
| `provider-retry.js` | 60.29 | 35.29 | 83.33 |
| `questions.js` | 45.68 | 33.33 | 84.62 |
| `routing.js` | 100.00 | 88.06 | 100.00 |
| `session-context.js` | 100.00 | 86.77 | 100.00 |
| `tool-error.js` | 100.00 | 100.00 | 100.00 |
| `tool-recovery.js` | 100.00 | 85.48 | 100.00 |
| `tool-scheduler.js` | 100.00 | 87.50 | 100.00 |
| `turn-diagnostics.js` | 100.00 | 97.50 | 100.00 |
| **All files** | **88.19** | **88.51** | **92.09** |

## Offline quality gate runs (2026-12-29)

Both gate invocations ran locally on 2026-12-29 — `node scripts/quality.mjs
--ci-installed` and `node scripts/quality.mjs` — against the same tree:
TREE_ID `abb3032a9cead8931e05efaa1a4aff7fe141ec387c54f00477ffb6f0db94cfe8`,
HEAD `153416222adf6eeffbab92e2821aae0c324a7b71`, DIRTY=true, 138 staged
inputs, with Node 24.22.1 and pnpm 12.29.0. Both reused the provisioned
node_modules ("reusing provisioned node_modules, no install"); no clean install
was performed in either run.

**Tests:** 197 total, 196 pass, 0 fail, 1 skipped. The single skip is
"restricted execution has no fallback on an unsupported platform" — only
applicable on unsupported POSIX platforms.

**Scripted eval:** 6/6 cases pass (`find-callers`, `add-locale`, `repair-test`,
`interrupt-reopen`, `recover-exploratory-read`, `stop-stagnant-inspections`).

**Smoke and replays:** both runs pass the packed release, the smoke test
(installed package smoke under `--ci-installed`, extracted package smoke under
plain), the offline PTY replay, and the offline release replay.

**Measured p95 and input loss:**

| Metric | `--ci-installed` | plain |
|---|---|---|
| `warm_start_ms_p95` | 175.7 | 184.15 |
| `key_echo_ms_p95` | 20.06 | 23.46 |
| `lost_characters` | 0 | 0 |

**Provisioned symlink layout vs clean install:**
- `--ci-installed` recreates the installed npm layout: a disposable installed
  prefix with per-dependency symlinks to the provisioned production
  dependencies, plus a bin link ("disposable installed prefix and bin link using
  provisioned production dependencies").
- plain extracts the CLI and symlinks the whole `node_modules` to the
  provisioned tree ("extracted CLI with dependency symlink (not an installer
  check)"); its "installed package smoke" stage is skipped because the local
  smoke uses an extracted package.
- The clean package install step was skipped in both runs (no installer
  invocation or fresh dependency resolution).

**Skips:** live model (not run by this gate; separate paired evidence required)
and clean package install. No hosted runs; no live pairs.

## Scope and gates

- No project lint is configured, and there is no coverage gate. The numbers
  above are a reference, not a threshold.
- This document records offline evidence only; it makes no live-model claims.
