# Toad UI migration

The Toad UI is implemented on this branch: `ui/main.py` (Textual app), `ui/bridge.py`
(ACP client) and `src/ui-bridge/server.ts` (bridge server, built to
`build/ui-bridge/server.js`). Seven Ink commands remain deferred.

## Architecture

`CLI → Python (cwd = checkout) → Toad UI → ACP over stdio → bridge server → Vain runtime`.

- **Toad UI** — Python Textual app (`ui/main.py` + `ui/bridge.py`) rendering with Toad
  widgets (`HighlightedTextArea`, `AgentResponse`, `OptionList` selectors); it depends on
  `batrachian-toad` 0.6.20, which is **AGPL-3.0** and requires **Python ≥ 3.14**.
- **Bridge server** — Node process (`src/ui-bridge/server.ts`) hosting the ACP server and
  wrapping the Vain runtime; the only component touching credentials, the SDK, the network.
- **Bridge client** — `ui/bridge.py`, declared "No host capabilities"; never receives host
  capabilities, never touches the credential store.
- **Launcher** — `src/terminal/launch-toad.ts`; resolves Python, asserts the UI and bridge
  are inside the checkout, spawns the UI with `stdio: inherit`, forwards signals.

## Command and function parity matrix

The Ink UI (`src/terminal/interface.tsx`) exposes **37 slash commands**; the Toad registry
(`src/ui-bridge/actions.ts`) covers **30**. The 7 absent ones are deferred. Acceptance is a
**requirement per command**, not a result: each command, when invoked from the Toad UI, must
call the same `Conversation` method with the same argument guards as the Ink UI and render
the same output.

| Group | Commands | Acceptance (requirement, unverified) |
| --- | --- | --- |
| Navigation & status | `/actions` `/help` `/status` `/history` `/report` `/summary` `/context` `/config` | Same commands and sheets as Ink; `/status` allowed while a submission is pending. |
| Sessions & queue | `/checkpoints` `/fork` `/sessions` `/resume` `/recover` `/continue` `/go` `/drop` | Same session/checkpoint/queue sheets and actions as Ink. |
| Models & access | `/models` `/mode` `/permissions` `/permit` `/skill` `/auto` `/pin` `/profile` | Same selectors and model/permission/profile changes as Ink. |
| Work & inspection | `/steer` `/tools` `/changes` `/diff` `/verify` `/scripts` | Same tool/change/diff/verification views as Ink; `/steer` allowed while a submission is pending. |

The registry guards every invocation: a pending permission decision blocks all actions; a
pending submission blocks all but `/status` and `/steer`; only `/fork`, `/mode`,
`/permissions`, `/skill`, `/pin`, `/steer`, `/scripts` and `/profile` accept arguments.

### Deferred (7 commands absent from the registry)

`/details` (toggles technical history — must be re-added), `/chatgpt` (edits ChatGPT settings
for the active profile), `/orchestrate` (starts/inspects experimental orchestration), `/show`
(shows a local text file here), `/addons` (manages add-ons), `/addon` (invokes an enabled
add-on command) and `/quit` (disconnects and exits — handled locally in the UI via
`action_quit`, not via the registry).

## Component reuse / adaptation inventory

The Toad UI adapts Vain's functionality to Toad/Textual widgets rather than reusing Ink
components. Tests exist (`ui/tests/test_ui.py`, `tests/toad-bridge.test.mjs`); no result is
claimed here.

## Licensing gate

- **Toad** (`batrachian-toad`) is **AGPL-3.0**.
- **Vain** has **no license file and no `license` field**; the README warns not to assume the
  source is available under an open-source license until one is added.

This is a **gate and a decision point**, not a conclusion: before any Toad UI is distributed,
the AGPL-3.0 obligations (copyleft, network-use terms) must be reconciled with Vain's
undeclared license and any commercial distribution plans.

## Platforms and compatibility

- **Python ≥ 3.14** — Toad requires it. Prepare a venv (e.g.
  `python3.14 -m venv .tmp-cache/toad-venv`) and install `batrachian-toad==0.6.20` explicitly.
- **Node ≥ 24** — `package.json` `engines`.
- macOS is the primary supported platform. Linux and Windows are **experimental preview**;
  there is **no native Windows assumption** — restricted commands rely on the macOS sandbox,
  and Windows runs only the Node.js executable, without WSL.

## Constraints

- Session state lives in the host's SQLite store (workspace/profile/id), not in the Toad UI;
  the Toad UI sees a stable ACP session id per launch.
- The launcher passes the actual absolute workspace and state directory to the bridge, and the
  bridge asserts they are absolute.
- The launcher does not sanitize the child environment; the child inherits the launcher's
  environment. No security guarantee is made about the inherited environment.
- `VAIN_TOAD_PYTHON`, if set, must be an absolute path. Prefer omitting it so the launcher
  uses the checkout's venv; the containment check applies to the default venv, not to the
  override.

## Security

- Credential redaction: `scrub()` in `src/ui-bridge/presentation.ts` strips control sequences
  and redacts common credential literals before anything is rendered.
- Consent previews are never authorized from an incomplete or redacted preview.
- Permission options are strictly validated (exactly two options, `deny` → `reject_once`,
  `allow` → `allow_once`/`allow_always`), never retried, and denied on a broken pipe.
- Process containment: the launcher asserts the Toad UI and bridge are inside the checkout
  and uses `python -I -B` (isolated, no bytecode).

## Usage

```sh
pnpm run build                                  # build the bridge server and CLI
node build/terminal/cli.js                      # Ink UI (current default)
node build/terminal/cli.js --ui toad             # Toad UI
```

To use a specific Python, set `VAIN_TOAD_PYTHON` to an **absolute** path. No dependencies are
auto-installed: prepare the checkout first (build the bridge server, create the venv, install
`batrachian-toad==0.6.20`). The `poc/toad/` PoC runs the client against a simulated adapter;
it is **not** the target architecture.
