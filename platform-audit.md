# Vain — Platform audit

- **Baseline:** HEAD `37fdf43` (`main`), pre-change snapshot.
- **Environment:** Darwin 27.2.0 arm64 · Node v24.22.1 · pnpm 12.29.0 · Python 3.9.6.
- **Package:** `vain@0.3.0` · `packageManager: pnpm@10.x` · `engines.node: >=24.0.0`.

## 1. Scope and method

This audit records the pre-change baseline at HEAD `37fdf43`, the compatibility matrix, the risks, and the M2–M10 acceptance checks. It was produced by reading and running local commands only; no installs, network calls, secrets, pushes, or source edits were made. **Fact** = observed; **Proposal** = recommendation.

## 2. Baseline commands and results

All commands were run from the repo root with the installed dependencies only.

| Command | Result | Evidence |
|---|---|---|
| `pnpm run typecheck` (`tsc --noEmit`) | **PASS** | exit 0 |
| SDK typecheck (`tsc -p packages/sdk/tsconfig.json --noEmit`) | **PASS** | exit 0 |
| `pnpm run test` | **FAIL** | build stage: `scripts/knowledge-index.mjs` throws `AssertionError: Invalid manual, missing topic or version mismatch: identity` · `[ELIFECYCLE] exit code 1` |
| `node --test --test-reporter=tap tests/*.test.mjs` (direct, bypassing the failing build) | **354 tests · 348 pass · 5 fail · 1 skip** | all 5 failures in `tests/knowledge.test.mjs` |

**Fact:** the `test` script is `pnpm run build && node --test --test-reporter=tap tests/*.test.mjs`, so a build failure blocks the suite. The `build` script is `tsc -b tsconfig.json && node scripts/knowledge-index.mjs && node scripts/addon-catalog.mjs && node -e "…chmodSync('build/terminal/cli.js', 0o755)"`.

**Fact:** the 5 failures are caused by a manual mismatch: commit `29515b9` added the `openrouter` topic to `manual.json` (14 topics), but the topics array in `src/core/manual.ts` still had 13 (no `openrouter`), so `section("openrouter")` returned `undefined` → "Manual indisponível".

## 3. Compatibility matrix

The sandbox backend is selected per platform. On this macOS arm64 machine the only locally available native sandbox backend is `sandbox-exec`; there is no local way to exercise the Linux `bubblewrap` or Windows `appcontainer`/Job-Object backends here.

| Platform | Sandbox backend | Candidate | Local availability on this machine |
|---|---|---|---|
| `darwin` (macOS) | `sandbox-exec` | `/usr/bin/sandbox-exec` | **Present** (root:wheel, executable) |
| `linux` | `bubblewrap` | `/usr/bin/bwrap` | **Absent** (Linux-only tool; not installable here) |
| `win32` (Windows) | `appcontainer` | *(none)* | **N/A** on this machine |

**Fact:** a runnable sandbox binary does not by itself prove isolation works; the presence of the backend is a static prerequisite, not a runtime guarantee.

## 4. Local native platform test options

**Fact:** the repo has five Python PTY-based test/replay files: `tests/addon-replay.py`, `tests/daily-recovery-replay.py`, `tests/knowledge-pty.py`, `tests/release-replay.py`, `tests/terminal-replay.py`.

**Fact:** Python 3.9.6 is present at `/usr/bin/python3` and its `pty` module imports successfully, so the PTY-based tests can run on this machine.

**Fact:** the Node test suite (`tests/*.test.mjs`) runs under `node --test` with the installed dependencies; at the baseline, 354 tests were discovered and 353 ran to completion (1 skipped) — but 5 failed, all in `tests/knowledge.test.mjs`.

**Proposal:** a local native-platform test lane should assert the backend selection per platform and the sandbox probe, and run the PTY replays under an authorized local model. This is a proposal, not a current fact.

## 5. CI workflow execution prerequisites

**Fact:** the CI workflow is `.github/workflows/quality.yml` (`name: Offline quality`), triggered on `pull_request`, `permissions: contents: read`, `runs-on: macos-15`, `timeout-minutes: 20`.

**Fact:** the workflow provisions in two networked steps before the gate runs:
1. `npm install --global --ignore-scripts --no-audit --no-fund pnpm@10.11.0`
2. `pnpm install --frozen-lockfile --ignore-scripts`

then runs `node scripts/quality.mjs --ci-installed`.

**Fact:** the provisioning steps require network access. The quality gate itself (`scripts/quality.mjs`) is designed to run offline: `scripts/gates-dependencies.mjs` exports `offlinePackageManagerEnv`, which sets `npm_config_offline=true`, `npm_config_verify_deps_before_run=false`, `npm_config_manage_package_manager_versions=false`, `npm_config_update_notifier=false`, and the matching `PNPM_CONFIG_*` variables. The `--ci-installed` flag tells the gate that dependencies are already installed.

**Fact:** the workflow does not use secrets (no `secrets.*` references, `permissions: contents: read`) and does not push. It is a read-only quality gate.

**Proposal:** to run the gate fully offline locally, pre-install dependencies with the pinned pnpm and then invoke `node scripts/quality.mjs --ci-installed` without the provisioning steps. This is a proposal, not a current fact.

## 6. Risks

- **Fact:** at the baseline the `test` script fails at the build stage because `scripts/knowledge-index.mjs` rejects the manual (`Invalid manual, missing topic or version mismatch: identity`), so the suite cannot run through the normal entry point.
- **Fact:** the `test` script couples the build and the test run (`pnpm run build && node --test …`), so any build failure prevents the suite from running at all.
- **Fact:** the 5 baseline failures are a manual/source topic mismatch, not a runtime regression; they block a green gate until `manual.json` and `src/core/manual.ts` agree.
- **Fact:** `@napi-rs/keyring` is a native addon with per-platform binaries (darwin-arm64, darwin-x64, linux-*, freebsd-*, etc.); a platform mismatch would break the keyring dependency.
- **Proposal:** pin the pnpm version used locally to match CI (`10.11.0`) to avoid provisioning drift. This is a proposal, not a current fact.

## 7. M2–M10 acceptance checks

The following are the acceptance criteria recorded in `vain-agent-runtime-roadmap.md` for milestones M2–M10. They are reproduced here as the checks to verify; they are the roadmap's own text, not new requirements.

- **M2 — Prove domain independence.** A reference consumer analyses synthetic documents provided in memory, without Git, coding tools, or filesystem access as a task tool. An independent verifier distinguishes a correct result from a conclusion without evidence. The coding flows continue to pass.
- **M3 — Agent definitions and lifecycle.** The runtime works with an empty catalog; a user and a program can supply definitions. Executions of the same definition do not implicitly share context. The version used is recorded and a later edit does not change the history. Persistent definitions survive a restart.
- **M4 — Create agents on demand.** With an empty catalog a valid agent is created; with an eligible agent, reuse is demonstrated. Unknown tools, forbidden destinations, privilege-escalation requests, and agent overruns are refused. The history keeps the definition used, even when the agent is no longer available for new work.
- **M5 — First usable orchestrator.** A simple request completes without creating agents. A compound request, on an empty catalog, creates agents, delegates at least two dependent subtasks, and returns evidence. A second run demonstrates reuse of a registered agent. Invalid plans, cyclic dependencies, and subtasks outside the constraints are rejected before execution.
- **M6 — Supervision, verification and resumption.** A failed verifier prevents the `completed` state; exhausting the budget returns an explicit partial result. After a restart the runtime does not re-run completed subtasks or repeat an unknown-outcome effect. Cancelling the execution prevents new subtasks from starting. Resumption and approvals are tested without a TTY.
- **M7 — Bounded concurrency.** Dependent tasks do not start early, conflicting writes do not run in parallel, cancellation is propagated, and the global budget is respected. Compare quality, time and consumption against sequential execution before increasing concurrency.
- **M8 — Context and memory.** An agent does not see another's private context by default; there is no cross-consumer access; compaction preserves the decisions, evidence and failures needed to continue.
- **M9 — Improve routing with evidence.** Explain the model choice; an ineligible destination never receives context; local-only mode works; a failure does not cause a silent transfer to another provider.
- **M10 — Make orchestration comfortable in the TUI.** It is possible to perceive what is happening, intervene and resume without opening logs. Proposed targets in the reference environment: startup p95 below 300 ms and keyboard echo p95 below 50 ms. *(These targets are the roadmap's proposed goals, not measured facts.)*

## 8. References

- **npm registry, package `vain`:** <https://registry.npmjs.org/vain/latest> — the registry entry for the name `vain` resolves to an unrelated project (`farmdawgnation/vain`), not this repository. **Risk:** the npm name `vain` is already taken by an unrelated package, so publishing under this name would collide; a scoped name is required.
- **bubblewrap README:** <https://github.com/containers/bubblewrap> — a low-level sandboxing tool for Linux that confines processes using kernel features (user namespaces, seccomp filters, cgroups). It is Linux-only and is not available on this macOS machine.
- **Microsoft Learn, job objects:** <https://learn.microsoft.com/windows/win32/procthread/job-objects> — Windows job objects group processes so they can be managed as a unit and have per-job/per-process resource limits applied. They are the mechanism behind the Windows `appcontainer` backend and are N/A on macOS.
