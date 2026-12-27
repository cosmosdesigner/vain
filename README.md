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
  optionally configure the OpenAI adapter for personal cloud inference.
- **Capability-aware routing.** Auto chooses only models whose recorded
  capabilities and context budget fit the task. A pin selects a candidate but
  does not bypass eligibility checks.
- **You stay in control.** Operations with side effects require approval.
  Remote inference is disabled by default, unavailable under the `work`
  profile, and requires per-request consent when enabled for `personal`.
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

OpenAI is an optional remote backend. To enable it, configure the personal
profile with `allowRemoteInference: true` and a stable `openAIHostId`:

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
      "tested": ["read"],
      "evidence": "Record the source and date of your capability check."
    }
  ]
}
```

Generate the UUID once (for example with `uuidgen`), prefix it with `urn:uuid:`,
and keep that host ID stable. Then sign in:

```sh
vain login --profile personal
```

On macOS, Vain stores the session in Keychain under the configured host ID.
If upgrading from file-based login, sign in again. Vain does not import or
delete the legacy file. Use `vain logout --profile personal` before changing
the host ID. `doctor` does not unlock Keychain or verify the stored session.
Expired sessions refresh on demand. Newly discovered models are listed but
cannot be routed until you configure their context and tested capabilities.

The first request to a remote destination still shows the destination and
outbound context for consent. Cloud inference is always blocked for `work`.
Credentials are stored separately from `config.json`; do not copy them into
the repository or share them.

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
- A request to a remote provider is blocked by default. Enabling personal
  remote inference is not blanket consent: destinations and outbound context
  are shown for each request.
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

## Project documentation

- [Daily interface and configuration](daily-interface.md)
- [Installable add-ons and SDK](add-ons.md)
- [Release, install, upgrade and rollback](release.md)
- [Acceptance matrix](acceptance-matrix.md)

## License

No license file is currently included in this repository. Do not assume that
the source is available under an open-source license until one is added.
