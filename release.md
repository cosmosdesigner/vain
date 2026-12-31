# Vain local release

Requires Node.js 24 or later on macOS, Linux or Windows — any terminal, with no
POSIX requirement. Restricted commands are platform-dependent: macOS uses the
system `sandbox-exec` (Seatbelt); Linux is experimental and needs Bubblewrap
(`bwrap`) and `/usr/bin/prlimit`; Windows is experimental, runs natively
without WSL and supports only the host Node runtime through the compiled
native helper. If a backend is unavailable, Vain blocks restricted commands;
there is no unrestricted fallback. The npm registry name `vain` resolves to
an unrelated project, so install Vain only from the verified release artifacts
described here, never from a registry lookup.

## Install

The generated release directory is the trusted directory. It keeps the `vain`
and `vain-sdk` tarballs, `SHA256SUMS`, `install.sh` and `install.ps1` beside a
copy of `release-artifacts.mjs`; each installer verifies the artifacts through
that file before installing, so it must stay alongside them.

On macOS and Linux:

```sh
cd /path/to/release
./install.sh
```

The installer requires Node.js 24 or later and pnpm, and installs into
`~/.local/vain/current` by default without replacing another launcher. It
prints the exact executable path and PATH entry. Use `--offline` when all
dependencies are cached, `--sdk` to install the optional add-on SDK too,
`--prefix DIR` for a different install location, or `--uninstall` to remove
the installation; user state is never removed.

On Windows, from PowerShell:

```powershell
cd C:\path\to\release
.\install.ps1
```

The Windows installer defaults to `%LOCALAPPDATA%\Vain\app` and accepts
`-Offline`, `-Sdk`, `-Prefix DIR` and `-Uninstall`. Windows restricted
commands require the native runner, which MSVC builds from source:

```powershell
# From an MSVC Developer PowerShell for the target architecture
pwsh -File scripts/build-windows-helper.ps1
```

The script compiles `native/windows/runner.cpp` with `cl.exe` into
`build/native/windows/vain-runner.exe`: an AppContainer (LPAC) job runner
with a 60 s deadline, 16 active processes, 512 MiB commit per process and a
1 GiB job commit. Only the Windows pack includes this helper binary; the
macOS and Linux packs rely on the system sandbox (`sandbox-exec`, Bubblewrap)
and ship no helper.

To upgrade, re-run the installer with the same prefix (the default or your
`--prefix`/`-Prefix` location); it updates that prefix in place and does not
touch user state.

From the source checkout with the locked development dependencies already
installed (`pnpm install --frozen-lockfile`), run
`pnpm run pack:release /absolute/path/to/new-release-dir`. The command compiles
both packages in fresh staging, without touching existing build outputs. Save
both tarballs, `SHA256SUMS` and the generated installers. Use versioned,
separate prefixes for upgrades:

```sh
RELEASE=/absolute/path/to/release
PREFIX="$HOME/.local/vain/0.3.0"
(cd "$RELEASE" && shasum -a 256 -c SHA256SUMS) &&
  mkdir -p "$PREFIX" &&
  pnpm --dir "$PREFIX" add --ignore-scripts \
    "$RELEASE/vain-0.3.0.tgz" "$RELEASE/vain-sdk-1.1.0.tgz"
"$PREFIX/node_modules/.bin/vain" --version
```

Add `--offline` if the installation cache already has all dependencies. Keep
the installed prefix (including `pnpm-lock.yaml`) for rollback; the checksums
pin the two Vain artifacts, not every dependency resolved on first install. Add-on authors can
install only the SDK tarball in their projects.

### Experimental headless runtime

The `vain` tarball also exposes the ESM entry `vain/runtime/v1` and its TypeScript
declarations. Import `createEngine` for a single headless turn, `createRegistry`
for a consumer-scoped agent registry, or `createOrchestrator` for task execution
and delegation. `selectAgentModel` checks route eligibility without running
inference. The host supplies the model, tools, resources and policy; no
terminal or provider protocol is required. This is a pilot API and may change.
Add-ons still use `@vain/sdk`.

Use the run handle's `result` promise and `cancel()` method, and pass `onEvent`
to observe progress. Check the returned `status` and `reason`; a blocked run is
not a completed result. For a pending approval, call `resume` with the original
run identity and the exact approval ID plus `allow` or `deny`. When resuming an
orchestration, supply the currently authorised tools and resources again.
Resume is not an exactly-once effect guarantee; an unknown effect must be
reconciled, not automatically retried. The engine's result promise can reject
on invalid input or journal failure; consult the last committed result before
assuming an operation did not happen.

Orchestration uses an in-memory journal by default. To share it across
orchestrators in one process, pass the same `createMemoryOrchestrationJournal()`
instance as `journal`. For restart recovery on one host, pass
`createFileOrchestrationJournal("/path/to/private-orchestration-journal")`
instead. Use a trusted directory restricted to the host application: the
append-only snapshots can contain task resources and transcripts. Reopen with
the same directory and `consumerId`, then look up or resume the same `runId`.
Only use `recoverInterrupted: true` once the previous worker is known stopped.

Both factories are exported from `vain/runtime/v1`; when declaring `journal`
separately in TypeScript, pass `<OrchestrationSnapshot>` as the factory's type
argument. A direct `journal.commit(key, revision, snapshot)` with a stale
revision (or `null` when the run already exists) rejects with the exported
`JournalConflictError`. Re-read before deciding what to do; do not retry an
external effect merely because a journal commit conflicted.

The [documents example](tests/fixtures/runtime-documents.mjs) can be copied into
a separate project that has the `vain` tarball as a dependency and run with
`node runtime-documents.mjs`. It uses synthetic in-memory data and a scripted
model. The offline quality gate typechecks and runs the same example against
the compiled tarball.

To register an agent you own, copy [runtime-register.mjs](tests/fixtures/runtime-register.mjs)
into the same kind of consumer project. Save a JSON definition such as:

```json
{
  "id": "document-reader",
  "version": 1,
  "instructions": "Cite the document you observed.",
  "capabilities": ["extract"],
  "tools": [],
  "model": {},
  "budget": { "modelRounds": 2, "toolCalls": 0, "timeoutMs": 2000 }
}
```

In the consumer workspace, choose a private SQLite location and import that file explicitly:

```sh
mkdir -p -m 700 "$HOME/.local/state/my-docs"
DB="$HOME/.local/state/my-docs/agents.sqlite"
node runtime-register.mjs import my-docs "$DB" ./agent.json
node runtime-register.mjs list my-docs "$DB"
```

Use the same consumer ID to see the registered definition after reopening. A
replacement must have a higher version. Invalid definitions fail with a nonzero
exit status. This only stores declarative JSON; it does not scan for agents,
execute code or grant permissions.

### Launch the terminal client

Start `vain` in the intended workspace. On a fresh workspace, `/models` (Ctrl+T)
can select a model already installed on the local Ollama daemon, without editing
JSON or choosing a profile. No download is performed. Local mode disables cloud
and add-ons and restricts commands to individually approved sandboxed runs.
Vain creates its private state directory when opened. To supply a catalogue, create it with
`mkdir -m 700 "$HOME/.vain"` if absent and place a copy of
`vain.config.example.json` there as `config.json`. Set the actual model IDs,
context limits and tested capabilities. Optionally choose `--profile personal`
or `--profile work`; `--state-dir DIR` lets you use separate private state
directories. An explicit workspace binding is remembered.

```sh
"$PREFIX/node_modules/.bin/vain" doctor --profile work
"$PREFIX/node_modules/.bin/vain" --profile work
```

`doctor` does not bind profiles, create state, use inference, connect to cloud
or read credentials. It probes numeric loopback only, without redirects;
`configEntry` is the one-based index in `config.json`'s `models`. Configured
capabilities are evidence recorded by the operator, not retested by doctor.
The restricted command probe runs `/usr/bin/true` through the real runner;
it is not a full sandbox enforcement test. Login status is local presence only:
`local-record-present-unverified` does not prove a valid token, matching account,
plan permission or inference access; `keychain-not-probed` means `doctor` did not
open Keychain. Exit 1 means incompatible runtime, invalid/unreadable state or a
conflicting binding; offline providers are reported in JSON.

### Optional ChatGPT validation

Keep the `local` and `work` pilot local-only. If testing ChatGPT in `personal`,
enable remote inference in `/chatgpt` with a stable host ID, then connect from
`/models` (or use `vain login --profile personal`). Browser sign-in uses a
loopback callback. macOS stores the login in Keychain keyed by host ID; older
file-based logins are not imported. Outside macOS the owner-only file fallback
holds one login at a time. Never include a login record, token or account
identifier in release artifacts or diagnostics.

With explicit authorization and only synthetic data, check login, discovery,
pinned chat, outbound preview and denial, the no-effects `/models` function
test, renewal, cancellation and logout. Verify that a different account blocks
the current client, and restart/review the destination and outbound context
before approving any send. Record expired, plan-incompatible and rate-limited
results as such; they are not passes. Record usage only when the API reports it.
A discovered model, a function round trip and a task-validated model are
different evidence levels. Offline fixtures do not validate live account access,
Keychain, model competence or real performance. This optional live check is not
a gate for local use.

## Upgrade, back up, restore and roll back

1. Exit **all** Vain clients using the old state. Back up the entire state,
   including SQLite sidecars, output files, config, bindings and add-on data.
   Do not copy a running database. Keep the same absolute workspace paths for
   resume. Back up repositories separately; restoring Vain state does not
   undo repository edits. Login records are outside the Vain state — do not
   copy or include them in a support archive.
2. Install into the new prefix. Test the new bin on a separate copy of the
   backup, in the same workspace path (use a disposable workspace for changes).
   Open `/sessions`, then `/resume` for unfinished work; keep the original
   eligible backend in config. Only then open the original state with the new
   bin. Do not start an old bin on a state already migrated by a new one.
3. To restore or roll back, **leave the upgraded state untouched**; create a
   private restore directory from the pre-upgrade backup and explicitly run
   the previous bin there. Use the same command with the current bin to
   restore without downgrading, if the backup schema is compatible.

```sh
# Set these first: STATE (previous state), OLD_VAIN (absolute previous bin).
# Run backup before upgrading; keep BACKUP in a private location outside the repo.
umask 077
BACKUP=$(mktemp -d "$HOME/.vain-backup.XXXXXXXX")
cp -pR "$STATE/." "$BACKUP/"
TRIAL=$(mktemp -d "$HOME/.vain-trial.XXXXXXXX")
cp -pR "$BACKUP/." "$TRIAL/"
"$PREFIX/node_modules/.bin/vain" --state-dir "$TRIAL"

# Recovery: run from the original workspace with all clients closed.
RESTORED=$(mktemp -d "$HOME/.vain-restored.XXXXXXXX")
cp -pR "$BACKUP/." "$RESTORED/" && "$OLD_VAIN" --state-dir "$RESTORED"
```

Do not prune the previous prefix or backup until you no longer need rollback.
Registry publication and changing the default launcher are explicit user actions.
