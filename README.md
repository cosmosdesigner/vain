# Vain

```text
                                                                                                           
                                                                                                          
                                                                                                          
                                                                                                          
                                                                                                          
                                                                                                          
                                                                                                          
                                                                                                          
                                                                  .                                       
                                                            .   .:                                        
                                                                 :: :-::=:                                
                                                                 .==    -=                                
                                                                        *:                                
                                                                        -===:     :*####:                 
                                                                            :+-  .##*:::                  
                     .. .:       .                                           ==  =##.                     
                          :::::: .              .:-::.             .+#######+++.:##=                      
                       ...     .-=      :++===**=:::=+##*-.      -##*:    :=*#####=                       
                                 .+.  =+:  +#-       :+###########=                                       
                            .      =+=..:**:      :*#=.      .:.                                          
                      :::..:-::--=======:      :=*+.                                                      
                   .:.     :.                :*+:                                                         
                  ..    .::                 =*                                                            
                                           ==                                                             
                                         .*:                                                              
                                        :+                                                                
                                       :=.                                                                
                         ....:::=-::::::                                                                  
                         .::   .:                                                                         
                        :      : .                                                                        
                       .:                                                                                 
                        .     .                                                                           
                                                                                                          
                                                                                                          
```

**A local-first coding agent for the terminal.**

Vain routes coding work to eligible local or explicitly permitted remote models,
keeps a durable record of each turn, and asks before sensitive operations. It
works in an existing workspace without requiring a Git repository, a hosted
service, or an add-on runtime.

> The name is a nod to a vein: a branching path that carries work through the
> system. The diagram is deliberately text-only, so it renders in any terminal.

## What it does

- **One conversation, multiple backends.** Use Ollama or llama-server locally;
  optionally configure the OpenAI adapter for cloud inference in `personal` or `work`.
- **Capability-aware routing.** Auto chooses only models whose recorded
  capabilities and context budget fit the task. A pin selects a candidate but
  does not bypass eligibility checks.
- **You stay in control.** Operations with side effects require approval.
  Remote inference is disabled by default and normally requires per-request consent
  when enabled for `personal` or `work`. Local mode does not allow it.
- **Durable sessions.** Turns, tool activity and edits are journaled in SQLite.
  Browse saved sessions, inspect technical history and recover unfinished work.
- **A focused terminal UI.** Draft multiline prompts, queue follow-ups, inspect
  tool output and changes, and use keyboard or supported pointer scrolling.
- **Bounded add-ons.** Optional local bundles run in a restricted QuickJS
  worker and access the workspace only through the broker and granted scopes.

## Quick start

### Requirements

- Node.js **24 or newer**
- pnpm 10
- An interactive POSIX terminal

Restricted command execution requires macOS `sandbox-exec`; Vain has no
unrestricted fallback when that sandbox is unavailable.

### Build from source

```sh
git clone https://github.com/cosmosdesigner/vain.git
cd vain
pnpm install --frozen-lockfile
pnpm run build
node build/terminal/cli.js --help
```

Run Vain from the workspace you want it to work in:

```sh
cd /path/to/your/project
node /path/to/vain/build/terminal/cli.js
```

Or install the package's `vain` executable and run `vain` in that workspace.
See [Local release and installation](release.md) for the versioned release
workflow.

### Start with an installed Ollama model

Start Ollama with a model already installed, run `vain` in your workspace and
open `/models` (Ctrl+T). Select an installed model and send a prompt. No JSON or
profile choice is required. Vain does not download models. Discovery is local;
it does not certify tool support. The selection applies to this launch.

An unbound workspace starts in local mode: no cloud or add-ons, commands require
approval and the restricted runner has no unrestricted fallback. Optional
`personal` and `work` profiles are available from `/profile` or via `--profile`.

### Configure a catalogue or an optional profile

Vain keeps configuration and session state in a private `~/.vain` directory,
outside the workspace. For an explicit catalogue, start with the example:

```sh
mkdir -m 700 -p "$HOME/.vain"
cp -n /path/to/vain/vain.config.example.json "$HOME/.vain/config.json"
```

Edit `config.json` to match a model actually served on your machine, its
effective context size, and capabilities you have tested. The example uses
Ollama at `127.0.0.1:11434`; it is not a universal model or capability claim.
Never put access tokens, passwords or credentials in this file.

To opt into a profile:

```sh
vain --profile personal
# or:
vain --profile work
```

The binding is remembered; Vain will not silently switch it later. Local-mode
sessions are kept separate from both profiles. Use `--state-dir DIR` if you want
a different private state directory.

## OpenAI sign-in (optional)

OpenAI is an optional remote backend. In the TUI, bind the workspace to
`personal`, then use `/chatgpt` to enable remote inference and enter or generate
a stable host ID. Changes apply immediately. To sign in, open `/models` and
select **Ligar conta ChatGPT**. Keep `work` local-only for the daily pilot;
although it supports explicit remote configuration, no cloud test is required
for either `work` or the unbound `local` profile.

After sign-in, choose a discovered model marked **add for chat (no tools)**.
Enter a context budget, or press Enter to use 8,192 tokens as a starting budget
(not a verified model limit). Vain saves the model and pins it for the next
turn. Send a message and review the outbound context before approving it.
On a later launch, select the saved model again in `/models`. Chat-only models
have no workspace tools and are never selected in Auto by default. To enable
the shared Vain tools for the selected ChatGPT model, reopen `/models` and choose
**manage function tools → Test and enable**. This sends up to two synthetic
requests with no workspace data or effects. The mode is saved, but the
compatibility check is scoped to the current account and launch; repeat it
after a restart or reconnect. Use **Switch back to chat only** to undo.

The function test verifies the protocol, not coding-task capabilities. Explicitly
select the validated model to use it; Auto still requires independently evaluated
capabilities. Built-ins and enabled add-on tools use the same local registry,
permissions and sandbox as local providers.

You can also configure `allowRemoteInference: true` and `openAIHostId` directly
in the active profile in `config.json`. For example:

```json
{
  "profiles": {
    "personal": {
      "commands": "personal",
      "allowRemoteInference": true,
      "openAIHostId": "urn:uuid:REPLACE-WITH-A-STABLE-UUID"
    }
  },
  "models": [
    {
      "key": "openai-model",
      "runtime": "openai",
      "model": "MODEL_ID",
      "contextTokens": 32768,
      "reserveTokens": 4096,
      "chatOnly": true,
      "tested": [],
      "evidence": "User-set context budget; no task capabilities tested."
    }
  ]
}
```

Generate the UUID once (for example with `uuidgen`), prefix it with `urn:uuid:`,
and keep that host ID stable. Then sign in:

```sh
vain login --profile personal
```

For `work`, put the settings under `profiles.work` (omit `"commands": "personal"`)
and use `vain login --profile work`. Without `--profile`, CLI login and logout
use the workspace binding, falling back to `personal` if unbound. The
interactive `local` mode cannot connect to ChatGPT.

On macOS, Vain stores the session in Keychain under the configured host ID.
If upgrading from file-based login, sign in again. Vain does not import or
delete the legacy file. Run `vain logout` with the original profile before
changing its host ID. `doctor` does not unlock Keychain or verify the stored session.
Outside macOS, the file fallback stores only one login at a time; signing in
with another host ID replaces that login.
An expired session may renew on explicit `/models` discovery or an approved
request. Automatic routing does not renew credentials; if it cannot find the
remote model, reopen `/models` to see the account state. Discovery is not proof
of Responses or tool compatibility. An account change blocks outbound inference
in the existing Vain client, including chat-only requests. Reconnect if needed,
restart Vain and review consent again. A rate limit is not a request to switch
models; retry manually later. Usage is available if the provider reports valid
input/output counts.

At the default permission tier, review the destination and the actual outbound
request before each send: prompts, selected history, system instructions, tool
definitions and any included tool results. The login and model listing use
account metadata, not workspace content. Cloud inference is disabled by default.
Credentials are separate from configuration, journals and diagnostic output; do
not copy them into the repository or share them. Offline fixtures do not validate
a live ChatGPT account, plan, browser callback or production Keychain behavior.

## OpenRouter (optional)

OpenRouter is an optional remote backend that runs through your own API key;
there is no OAuth or browser sign-in. Bind the workspace to `personal` or
`work`, then enable remote inference and enter your key. In the TUI, open
`/models` and choose **OpenRouter · discover models** to list the models your
key can access. Vain lists model IDs from the OpenRouter model API; the key
itself is never displayed.

To add a model, pick a discovered entry marked **add with tools**. Enter a
context budget, or press Enter to use 8,192 tokens as a starting budget (not a
verified model limit). Vain saves the model with function tools enabled and
pins it for the next turn. Send a message and review the outbound context
before approving it. On a later launch, select the saved model again in
`/models`. Function tools are enabled during discovery but are not protocol-
verified the way the ChatGPT flow verifies them; treat the model as discovered
until you record task-validated capabilities. Auto still requires independently
evaluated capabilities and never selects such a model by default.

You can also configure this directly in the active profile in `config.json`:

```json
{
  "profiles": {
    "personal": {
      "commands": "personal",
      "allowRemoteInference": true,
      "openRouterApiKey": "sk-or-v1-REPLACE-WITH-YOUR-KEY"
    }
  },
  "models": [
    {
      "key": "openrouter-model",
      "runtime": "openrouter",
      "model": "MODEL-ID",
      "contextTokens": 32768,
      "reserveTokens": 4096,
      "functionTools": true,
      "tested": [],
      "evidence": "User-set context budget; function tools enabled, not task-validated."
    }
  ]
}
```

For `work`, put the settings under `profiles.work` (omit `"commands": "personal"`).
The interactive `local` mode cannot connect to OpenRouter. The API key must be
an `sk-or-v1-` value and is treated as a secret: it lives only in your private,
owner-only `config.json`, is never shown in `/models`, `/config`, `doctor`
output or journals, and must not be committed or copied into the repository.
Cloud inference is disabled by default; like ChatGPT, reviewing the actual
outbound request before each send at the default permission tier remains your
responsibility.

### Model evidence and route changes

Treat an installed or listed model as **discovered**. A successful response or
synthetic function round trip establishes **protocol compatibility** for the
operation tested, not coding ability. **Task validation** is operator evidence for
specific capabilities (`read`, `edit`, `run`). Auto filters by those capabilities
and effective context, then prefers a usable local model (keeping the previous
eligible local route where possible). A pin never falls back to another model.

When recording a real evaluation in the catalog's `evidence` field or a linked
sanitized report, record the date, Vain and runtime versions, model ID/digest,
template, profile, effective context and response reserve, `think` setting (if
applicable), fixture, results and any failures. Record time to first output and
generation rate separately when measured. Start with an already installed Ollama
model; measure llama-server and Splash separately. Do not copy fixture results
into a production catalog or interpret user-set context as a verified limit.

Transport failures do not move an active turn to another destination or
replay tools. If failures recur, review `/models` and choose a different route
explicitly at the next turn boundary. No model is downloaded automatically.

## Permission tiers

Use `/permissions` in the TUI. The tier applies to this launch and resets to 2
on restart or when binding a workspace to a profile.

- `/permissions 2` (default): review every remote send, commands and any
  writes requiring approval under the active profile.
- `/permissions 1`: approve a remote destination and model once for the current
  conversation, including subsequent prompts, history and tool results. Tool
  prompts are unchanged. Changing conversation, reconnecting, changing ChatGPT
  settings or selecting a tier clears the remembered approval.
- `/permissions 0` (YOLO): after confirmation, automatically approve eligible
  remote sends, commands and writes across conversations. Commands may change
  files or run programs without further notice. Only use in trusted workspaces.

No tier enables a blocked destination, disables sandboxing, grants add-on scopes
or retries a command with an unknown outcome without a decision.

## Everyday controls

| Action | Key or command |
|---|---|
| Send prompt / queue a follow-up | `Enter` |
| Add a line to the draft | `Ctrl+J` or `Alt+Enter` |
| Choose a model / return to Auto | `Ctrl+T`, `/models`, `/pin KEY`, `/auto` |
| Browse saved sessions / resume | `Ctrl+R`, `/sessions`, `/resume` |
| Inspect technical history / tools / edits | `/details`, `Ctrl+D` or `/tools`, `/changes` |
| Continue a paused queue / drop its oldest item | `/go`, `/drop` |
| Allow or deny an approval | `Ctrl+Y`, `Ctrl+N` |
| Show all shortcuts | `/help` |
| Exit | `/quit` or `Ctrl+C` when idle |

Use `vain --help` for startup options. Full UI behavior, configuration details,
profiles, approvals and recovery are documented in
[Vain daily interface](daily-interface.md).

## Safety and execution model

- Ordinary startup does not contact a provider, scan a repository or start an
  add-on runtime.
- Model discovery is on demand. A model's capabilities are operator-recorded
  evidence; Vain does not infer them from the model name or run inference to
  classify your request.
- Workspace reads, edits and commands go through the host policy and approval
  flow. Restricted commands have no unrestricted fallback.
- Remote inference requires profile opt-in. The default permission tier shows
  the destination and outbound context for each request.
- Session browsing does not replay external effects. An interrupted or
  uncertain command outcome requires a separate explicit decision before a
  retry.
- Add-on bundles are local files selected by you. Inspect their contents and
  digest; a “trusted” label is metadata, not permission to bypass policy.

For add-on format and broker limits, see [Installable add-ons](add-ons.md).

The [optional Git add-on](addons/vain-git/README.md) is a standalone SDK 1.1
example for macOS. Install it from `/addons` in either profile to enable
five sandboxed local queries without per-query prompts.

## Development

```sh
pnpm run typecheck
pnpm test
pnpm exec tsc -p packages/sdk/tsconfig.json
```

`pnpm test` builds the project and runs the Node test suite. The POSIX terminal
replay can also be run against the built CLI:

```sh
TEST_TMP=$(mktemp -d)
python3 tests/terminal-replay.py build/terminal/cli.js --temp-dir "$TEST_TMP" --launches 1
```

See [the acceptance matrix](acceptance-matrix.md) and
[development plan](coding-harness-development-plan.md) for project status and
design context.

### Offline quality gate

On macOS, with Node 24, pnpm, Python 3 and the checkout's dependencies already
available, run one command from the repository root:

```sh
node scripts/quality.mjs
```

The gate stages the selected source and checks in a private, canonical temporary
directory, then runs `pnpm run typecheck`, `pnpm run test` (including build),
`pnpm run eval`, release packing, CLI smoke and two required offline PTY replays.
The release replay checks caller lookup, test repair, restarting after
interrupted verification, and SQLite v1 migration and backup restore using a
compatibility fixture (not a previous Vain binary). Locally all CLI checks
use the extracted tarball and already provisioned dependencies;
the installed package smoke is `SKIP`. The local command does not install anything.

The hosted PR job uses macOS with real `sandbox-exec`, Node 24 and a pinned pnpm
10.x to provision `pnpm install --frozen-lockfile --ignore-scripts` before using
`node scripts/quality.mjs --ci-installed`. All hosted CLI checks use the packed
CLI in an equivalent installed layout under a disposable prefix: the package in
`node_modules`, its `.bin/vain` launcher, and only its production dependency
links from the provisioned lock graph. This does not run the release installer or
test fresh package resolution. Neither mode publishes anything or uses user state.
PTY traffic uses scripted loopback fixtures, not a live model.

The summary distinguishes `PASS`, `FAIL` and `SKIP`. Required failures, missing
or skipped cases (including handoff, the offline paired-baseline checks and
scripted evals), and unavailable required stages make the gate exit nonzero.
Files matching `tests/*.test.mjs` cannot be silently dropped from staging.
On macOS, the only accepted test skip is the
negative test for execution on an unsupported POSIX platform; the real sandbox
test must pass. Live models and clean package installation are explicitly `SKIP`,
never inferred from offline results. A local `PASS` is not a PR status. The
workflow defines the `offline-quality` job; requiring it for merges needs a
separate branch protection or ruleset change on the repository host.

The summary emits `TREE_ID` as 64 lowercase SHA-256 hex characters, with `HEAD`
and `DIRTY` separately. Use the hex value (without `TREE_ID=`) when recording
paired evidence; it identifies the bytes actually staged, not the commit or a
model result. The digest includes relative paths, executable flags and file
bytes from [the input allowlist](scripts/gates-tree.mjs), including eligible
uncommitted and non-ignored untracked changes. It excludes dependencies,
builds, credentials, real configuration/state and unrelated workspace files.
Do not put private data in public source inputs. The gate removes its temporary
workspace on completion.

## Project documentation

- [Daily interface and configuration](daily-interface.md)
- [Installable add-ons and SDK](add-ons.md)
- [Release, install, upgrade and rollback](release.md)
- [Experimental headless runtime](release.md#experimental-headless-runtime)
- [Runtime pilot](runtime-pilot.md)
- [Acceptance matrix](acceptance-matrix.md)

## License

No license file is currently included in this repository. Do not assume that
the source is available under an open-source license until one is added.
