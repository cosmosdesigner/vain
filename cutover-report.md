# Vain 0.3.0 · local cutover

The local candidate is `release-artifacts/0.3.0/` (`vain-0.3.0.tgz`,
`vain-sdk-1.1.0.tgz`, `SHA256SUMS`). See [release.md](release.md) for
installation, backup, upgrade and rollback. No publication or launcher change.

| Profile | Default cutover | Verified | Remaining blockers |
|---|---|---|---|
| Personal | **Hold**; local pilot only | Auto and pinned DTO against the Ollama wire fixture; live caller lookup and Auto DTO passed; cancellation and session recovery; empty and installed add-on states | Inconsistent live Ollama completion, no matched OpenChamber baseline, no live llama-server or OpenAI enrollment/tool round trip |
| Work (local-only) | **Hold**; disposable snapshots only | Restricted `npm test` passed after a scoped repair against the wire fixture; interrupted `npm test`, reopened the same conversation and reran successfully; no unintended paths or off-loopback Vain fetch observed; add-on grants and revocation | Live repair did not complete under the allowed command list; no matched OpenChamber baseline, no live llama-server, no physically disconnected Mac run |

Both recover to the unchanged incumbent with `open -a /Applications/OpenChamber.app`
and selection of the original workspace. For a Vain upgrade, from the original
workspace with clients closed, and with `BACKUP` and `OLD_VAIN` set as in the
release guide:

```sh
umask 077
RESTORED=$(mktemp -d "$HOME/.vain-restored.XXXXXXXX")
cp -pR "$BACKUP/." "$RESTORED/" && "$OLD_VAIN" --state-dir "$RESTORED"
```

The rollback check used the **SQLite v1 compatibility fixture**
(`tests/fixtures/session-v1.sql`, seeded/read by `tests/fixtures/legacy-session.mjs`),
not a previous Vain executable. The installed bin opened and migrated v1, then
`/resume` completed the original turn with the original session/turn IDs.
The config remained byte-identical. Restoring to a separate directory gave a
byte-identical copy of the pre-upgrade backup and the strict v1 reader accepted
it. The migrated original was not overwritten.

## What to compare

Target Mac: Mac17,16, Apple M5 Pro, 48 GiB, arm64, macOS 27.2.1 (26B131);
Node 24.22.1, pnpm 12.29.0, npm 11.19.1, Python 3.9.6.
OpenChamber 2.10.0 is installed, but [milestone 1](acceptance-matrix.md) has
no recorded OpenChamber samples. There is no matched baseline from which to
compute a speedup or a quality delta. The earlier **Vain** milestone 6 replay
is a different comparison: p95 175.73 ms launch and 20.59 ms echo.

| Installed bin (wire fixture, unless noted) | First observed milestone | Verified completion | User corrections | Unintended paths |
|---|---:|---:|---:|---:|
| Personal caller lookup | 66.28 ms | 134.23 ms | 0 | 0 |
| Personal DTO, Auto | 81.35 ms | 223.47 ms | 0 | 0 |
| Personal DTO, pinned | 77.43 ms | 218.51 ms | 0 | 0 |
| Work failing test repair | 67.06 ms | 359.59 ms | 0 | 0 |
| Work interrupt, reopen and rerun | 230.43 ms | 5,200.88 ms | 0 | 0 |

Times are monotonic from submission; the first milestone is a visible lookup
tool, first approval, or observed subprocess output before interrupt.
Verification means the UI showed exit 0 for edit cases and the fixture's
independent checks passed (the work cases include independent `npm test` in
the timed interval; DTO functional assertions run after its timed interval).
Personal DTO changed exactly four expected files and preserved `USER-NOTE.txt`;
work repair restored the original assertion byte-for-byte, changing only
`src/profile.test.ts`. The work interrupt row includes
one planned rerun and a 2 s test fixture delay, not a corrective intervention.
Deterministic wire timing is not real-model timing.

Packed PTY on the target Mac: first use **154.62 ms** (one sample, filesystem
cache not purged), warm p95 **182.40 ms** (30 samples, 174.00–184.13 ms;
target ≤300 ms), key echo p95 **20.92 ms** (33 characters while output streamed,
max 20.95 ms, target <50 ms), **zero lost characters**. No startup HTTP
attempts were detected in the 31 offline-endpoint launches; no routing
inference calls in the replay. Against the prior Vain milestone the warm p95
was **6.67 ms slower** and echo p95 **0.33 ms slower**; single-run differences
are not evidence of a stable regression. No OpenChamber latency or quality
delta is claimed.

### Live Ollama 0.40.19, `qwen3.5:9b`

| Personal DTO attempt | Result | Measured time from submission | Corrections / unintended paths |
|---|---|---:|---|
| Auto, initial | **FAIL** `empty_response`, after four expected patches and `npm test` exit 0 | Not captured by the initial failure harness | 0 prompts / four expected edits shown; no independent diff result |
| Auto, fresh retry | **PASS**, one GET and nine model POSTs; `npm test` exit 0 and independent assertions passed | 19.42 s to approval; 25.25 s to verified completion | 0 / 0 |
| Pinned, first attempt | **FAIL** `empty_response` after `npm test` exit 0 | 26.31 s to failure | 0 / 0 |
| Pinned, wire diagnostic retry | **FAIL** `unresolved_tool_failures`; one `invalid_arguments` search, later `npm test` exit 0 and final text streamed | 29.69 s to failure | 0 / 0 |

The successful Auto turn's first round reached HTTP headers in **76.58 ms**,
first visible output in **2,032.47 ms**, and Ollama reported **0.58 ms** model
load (already resident). Headers are not TCP connect time; first output can
be a complete tool call rather than a text token. The pinned diagnostic
observed non-empty final content and a normal stream stop on that attempt;
it did **not** capture the earlier `empty_response` round. This is a live
reliability failure, not a proved packaging or normalization regression.
No automatic retry, policy bypass or fabricated final response was added.
The first live caller attempt had the two paths in its completed journal,
but the harness timed out trying to find them in a collapsed transcript row;
it was changed to expand that row. A subsequent turn failed `empty_response`.
A fresh attempt passed in **7.37 s**, with a lookup visible at **1.94 s**,
no corrections and no changed paths (`rg` independently confirmed the two
callers). The first live work repair attempt requested `find` instead of the
only pre-approved command (`npm test`); the harness did not approve it, and
there were no edits or corrective prompts. The attempt stopped at **13.13 s**
including the harness timeout, not at verified completion.
A subsequent attempt legitimately requested `npm test` both before and after
the patch, but the single-approval harness stalled at the second request and
was cancelled. The final harness allows multiple exact `npm test` requests
but no other commands. On the fresh retry it refused `ls -la` at **3.61 s**;
again **zero corrections and zero changed paths**, but **no live work repair pass**.
The deterministic work rows and v1 recovery passed again after that harness fix.

For a matched baseline, create a new pair of disposable snapshots per case:

```sh
BASE=$(node tests/fixtures/dto-baseline/reset.mjs)
WORK=$(node tests/fixtures/dto-baseline/reset.mjs)
open -a OpenChamber "$WORK"
```

If OpenChamber opens without selecting the folder, use its workspace picker
to open `"$WORK"`. In the interactive client, explicitly select Ollama 0.40.19 `qwen3.5:9b` at
`127.0.0.1:11434`, if available, and verify local-only destination policy
before the work cases. Prepare matching starting states as in
[acceptance-matrix.md](acceptance-matrix.md). Start a monotonic timer at Enter;
record the first useful action, verification, any corrective human prompt or
edit, and `diff -ru "$BASE" "$WORK"`. Run the matrix verification in `"$WORK"`.
For add-field, use the same elaborated `INSTRUCTION` in `tests/terminal-replay.py`
in both clients (locale wins when present). Record intentional approval and the
planned interrupt/rerun separately from corrections. Report unmatched model,
input or workload rather than comparing them as like-for-like measurements.

## Exact prerequisites for remaining checks

- **Ollama reliability:** rerun the synthetic caller and repair rows plus both DTO routes
  with Ollama 0.40.19 and `qwen3.5:9b` on loopback. Keep the route/manual approval
  rules and the disposable preimages fixed. To investigate a pinned failure,
  add `--live-mode pin --wire-summary` to the live DTO command below. The wire
  summary only counts frame classes; it does not print model text or arguments.
- **Node 26:** install/activate an arm64 Node 26 build on the target Mac.
  Run `pnpm test`, `pnpm run typecheck`, `pnpm run pack:release "$NEW_RELEASE"`
  and the installed-bin replays below with that `node` first on `PATH`.
- **Live llama-server:** run an approved local `llama-server` with an installed,
  tool-capable GGUF/template; e.g.
  `llama-server -m "$GGUF" --host 127.0.0.1 --port 9931 -c 32768 --jinja`.
  Set the actual `/v1/models` ID and context in a disposable catalogue with
  `runtime: "llama-server"` and pin that key. Use
  `"$VAIN" doctor --profile personal --state-dir "$STATE"` from a synthetic
  snapshot, then `"$VAIN" --profile personal --state-dir "$STATE" --model "$KEY"`
  and run the caller/DTO rows. Repeat as work with a separate state directory.
- **Live OpenAI:** requires an eligible operator-approved ChatGPT plan,
  authorized enrollment in the existing adapter and its matching configured
  host ID; there is no supported enrollment CLI or Keychain integration in
  this candidate. Only after provisioning approved credentials separately,
  set the eligible model in the personal catalogue and enable
  `allowRemoteInference`. Run `"$VAIN" doctor --profile personal --state-dir "$STATE"`
  and use `"$VAIN" --profile personal --state-dir "$STATE" --model "$KEY"` in a
  synthetic snapshot. Review each consent prompt; check discovery, a real tool
  round trip, restart, expiry/refresh, revocation and logout. Do not copy
  credentials into the catalogue, backup or report. OpenAI is not an allowed
  work backend.
- **Host disconnected:** with a provisioned loopback model, turn off external
  connectivity on the Mac (keep loopback), run
  `python3 tests/release-replay.py "$VAIN" --temp-dir "$TEST_TMP" --live qwen3.5:9b --case repair`,
  then repeat the interrupt/resume row with the same model on a disposable work
  state. The test fetch guard blocks off-loopback Vain fetch; that is not a
  measurement with the host disconnected.

## Reproduce the installed checks

Use the install recipe in [release.md](release.md) in a new prefix; `VAIN`
below is its absolute `node_modules/.bin/vain`. `TEST_TMP` must be a private
temporary directory outside both the source checkout and the repositories
under test.

```sh
pnpm run typecheck
pnpm test
python3 tests/terminal-replay.py "$VAIN" --temp-dir "$TEST_TMP" --launches 30
python3 tests/release-replay.py "$VAIN" --temp-dir "$TEST_TMP"
python3 tests/addon-replay.py "$VAIN" --temp-dir "$TEST_TMP" --profile personal
python3 tests/addon-replay.py "$VAIN" --temp-dir "$TEST_TMP" --profile work
python3 tests/release-replay.py "$VAIN" --temp-dir "$TEST_TMP" --live qwen3.5:9b
python3 tests/terminal-replay.py "$VAIN" --temp-dir "$TEST_TMP" --live-only --live qwen3.5:9b
```

The two `--live` commands require the specific installed model and Ollama on
numeric loopback port 11434. Neither release replay uses your home directory
or actual Vain state as its test profile.

## Release gates

| Gate | Command and result |
|---|---|
| Build and reproducibility | **PASS** `pnpm run pack:release` twice to distinct empty paths; `cmp` matched the checksum manifests; `shasum -a 256 -c SHA256SUMS` verified each tarball |
| Types | **PASS** `pnpm run typecheck`; both packages compiled from clean source; strict `tsc --module Node16 --target ES2024 --noEmit` in an installed external SDK consumer |
| Unit/integration | **PASS** `pnpm test`: 107 tests; 106 pass; 1 skipped (non-macOS case); includes macOS restricted command enforcement and wire tests for all three adapters |
| Lint | **NOT TESTED (not applicable)**: no project lint script/configuration |
| Clean install | **PASS** `pnpm --dir "$PREFIX" add --offline --ignore-scripts <CLI> <SDK>`; SDK root and schemas ESM imports; installed `--version`, `--help`, `doctor`. `npm install --offline` was attempted first and **failed** with an empty registry cache entry for Ink; it is not the documented install path |
| Disposable installed PTYs | **PASS** the four deterministic Python replay invocations above after fixing test instrumentation (Yoga's embedded `data:` WASM is not traffic; expand the running command to observe output before cancelling) |
| Live Ollama release workload | **FAIL**: caller and one Auto DTO pass; initial Auto and pinned attempts failed completion; work repair did not pass under the agreed command scope. No packaging or adapter regression attributed without causal evidence |
| Independent review | No blocking implementation defects found; the requested digest-match/mismatch test was added and `pnpm test` re-run |
| Default launch cutover | **NOT TESTED / blocked**; see profile decisions and prerequisites above |
