[![Vain](brand-readme.svg)](https://cosmosdesigner.github.io/vain/)

# AI writes code. Vain verifies the work.

Vain is a local-first AI coding agent for your terminal. See which edits
passed your tests, control what tools can access and recover interrupted
work without automatically repeating commands.

[Try the interactive demo](https://cosmosdesigner.github.io/vain/#demo) ·
[Platform support](#platform-support) ·
[Quick start](#quick-start) ·
[Explore the SDK](https://cosmosdesigner.github.io/vain/sdk.html) ·
[Terminal guide](daily-interface.md) ·
[Toad UI migration (experimental, checkout-only)](toad-ui-migration.md)

## Platform support

The current `main` branch supports restricted commands on macOS.
The [native execution preview](https://cosmosdesigner.github.io/vain/#platforms)
adds Linux and Windows. Both are experimental. A working terminal alone
doesn’t tell you whether Vain can run a protected command.

| System | Restricted commands | What you need |
| --- | --- | --- |
| macOS | Available on `main` | The built-in macOS sandbox with `sandbox-exec` enabled |
| Linux | Experimental preview | Bubblewrap and `prlimit`, with permission to create an isolated environment |
| Windows | Experimental preview, no WSL | PowerShell, local NTFS storage and the native helper for your architecture. Only the Node.js executable running Vain is supported for restricted commands. |

**Check your setup.** With the preview installed, run `vain doctor` in your
project. It checks file access, editing and command execution separately.
If protected commands are unavailable, you can still use the file tools
your profile allows. An unverified result means the check was inconclusive.

The preview covers workspace commands. Add-ons that launch external programs
still require macOS. Use the [preview build and installation guide](https://github.com/cosmosdesigner/vain/blob/fdffd958edbccd836af45b5ab3a60e5e0397180d/release.md#install)
for the platform installers. The npm package named `vain` belongs to another project.

## What makes Vain different?

[Compare the interactive examples](https://cosmosdesigner.github.io/vain/#modes) or jump to [installation](#quick-start).

### Which changes can I trust?

**[Checks tied to file versions](https://cosmosdesigner.github.io/vain/#checks)** · Declare the files and command in your request. Vain records the versions it observes during the check. Open `/summary` to see whether the result still applies.

**[Edit protection](https://cosmosdesigner.github.io/vain/#changes)** · Before replacing a file, Vain compares its contents with the version the edit was based on. If the contents changed, Vain rejects the outdated patch. Inspect the most recent recorded Vain edit with `/diff`, even outside a Git repository.

**[Crash recovery](https://cosmosdesigner.github.io/vain/#recovery)** · Vain records the intent to run a command in SQLite before execution. On `/resume`, it checks for a result. If the command result is missing, Vain waits for your decision before retrying. For interrupted file edits, it compares the file with the before and after versions.

### Who decides what can run?

**[Permissions by task](https://cosmosdesigner.github.io/vain/#permissions)** · Ask, Plan and Review allow inspection only. Code can request changes. The host checks the active profile and permissions even when a model asks for more access. If the required protection is unavailable, Vain blocks the command. It never retries it without that protection.

**[Model selection](https://cosmosdesigner.github.io/vain/#routing)** · Auto checks whether a model is online, has room for the request and has been tested for the task. It prefers eligible local models and explains rejected choices. A failed request never silently switches the current turn to another provider.

**[Local and remote privacy](https://cosmosdesigner.github.io/vain/#models)** · New workspaces start in local mode with cloud models and add-ons off. Use Ollama, llama-server or Splash on loopback without a paid API key. Personal and work profiles keep separate sessions and grants. Remote inference requires explicit setup. By default, you review each outgoing request. Use `/context` to inspect the last recorded request locally or `/show PATH` to preview a file without sending it to a model.

**[Isolated add-ons](https://cosmosdesigner.github.io/vain/#extensions)** · The author declares access through `@vain/sdk`. The add-on runs inside QuickJS in a separate worker. It must ask the host for each read. The host checks the active package, grants and workspace rules.

### How does Vain keep work on track?

**[Progress detection](https://cosmosdesigner.github.io/vain/#loops)** · Vain compares the evidence returned by tools across rounds. Rewording a search that keeps returning the same results can still count as repetition. Active time and tool calls also have limits.

**[Session continuity](https://cosmosdesigner.github.io/vain/#continuation)** · Reopen a conversation in `/sessions`. Use `/resume` for unfinished work or `/continue` for a linked turn after an eligible partial result. Vain keeps your original instructions, decisions, edits and failed checks when fitting context into a smaller model. If the essential facts cannot fit, choose a larger model.

**[Experimental orchestration](https://cosmosdesigner.github.io/vain/#agents)** · Use `/orchestrate` for a read-only investigation. The planner can choose one task or delegate several. Vain records inspections and checks that the final answer covers verified tasks. It cannot certify the reasoning.

**[Experimental runtime](https://cosmosdesigner.github.io/vain/#runtime)** · With `vain/runtime/v1`, your app supplies the model, tools and policy. You can observe events, respond to pending approvals and distinguish a blocked task from a completed one without launching the terminal.

## Did the fix pass?

Imagine a login test that fails because its token expired in 2024.
In Code mode, include the file and the command you want Vain to check
on a separate line in your request.

```text
Fix the failing login test.
Verify auth.test.ts with `npm test`
```

Vain proposes a change to the test fixture.

```diff
- expiresAt: 1704067200000
+ expiresAt: Date.now() + 3_600_000
```

You approve the edit. What happens next depends on what Vain observes.

| What happens | What you know |
| --- | --- |
| You decline the test run. | The edit remains unverified. |
| The test passes on the edited file. | The declared check passed for that version. |
| You change the expiry to 30 minutes. | The earlier result no longer verifies the new edit. |
| Vain stops before it records the command result. | The outcome is unknown. Inspect the effects before deciding whether to retry. |

Open `/summary` to see the changes and checks recorded for the turn.
Vain uses the files you explicitly list. A successful command without a
declared scope does not verify an edit. A passing check cannot establish
that you tested every dependency or caught every bug.

[Try changing the file after the test passes](https://cosmosdesigner.github.io/vain/#demo)
or read about [verification](src/core/work-verification.ts) and
[recovery after a crash](durable-sessions.md).

## Quick start

You need **Node.js 24+**, **pnpm 10**, Git to clone Vain, and an interactive
terminal on macOS, Linux or Windows. Your own project can be any folder, even
without Git.

> **Running commands** is platform-dependent. macOS uses the system
> `sandbox-exec` (Seatbelt) and is the verified backend. Linux and Windows
> are experimental and unverified: Linux needs Bubblewrap (`bwrap`) and
> `prlimit`; Windows runs natively without WSL through `install.ps1` and
> the compiled native helper, and its restricted commands support only the
> host Node runtime. If a backend is unavailable, Vain blocks restricted
> commands; there is no unrestricted fallback.

The npm registry name `vain` resolves to an unrelated project. Install Vain
only from the verified release artifacts described in
[the release guide](release.md#install), never from a registry lookup.

Vain starts from either a **verified release** (the pinned, installed release)
or a **source checkout** (a development build).

### Verified release

Install the pinned release with the platform installer, then run the permanent
`vain` command. See the [installation guide](release.md#install) for the
installer, flags and upgrade steps. On Windows, use a release built on Windows
that matches your machine's architecture (x64 or arm64), because the native
runner is a Windows binary; then invoke the CLI from PowerShell:

```powershell
& "$env:LOCALAPPDATA\Vain\app\node_modules\.bin\vain.cmd"
```

### Source checkout

```sh
git clone https://github.com/cosmosdesigner/vain.git
cd vain
pnpm install --frozen-lockfile
pnpm run build
VAIN_CLI="$PWD/build/terminal/cli.js"
node "$VAIN_CLI" --help
```

In the same terminal, replace the example path with your project folder:

```sh
cd /path/to/your/project
node "$VAIN_CLI"
```

Prefer a permanent `vain` command? Follow the [installation guide](release.md#install).

### Ask your first question

Start [Ollama](https://ollama.com/) with a model already installed. No cloud account or paid API key is required for local inference. Inside Vain, type `/models`
or press **Ctrl+T** and choose the model for this session. Then try:

> Where does this project start? Show me the entry file and explain what it loads.

In unbound local mode, `/models` can discover installed Ollama models for a
trial without editing JSON. Vain never downloads a model for you.
If you already run llama-server or Splash, add the served model to the
[local catalogue](#terminal-and-configuration-reference) instead.
Discovery alone cannot tell you whether a model can use tools.

## Choose how much Vain can do

Type `/mode` to choose a mode. Ask, Plan and Review can inspect your project.
Switch to Code when you want Vain to make edits or run commands.

| Mode | Try asking |
| --- | --- |
| `/mode ask` | Where do we check whether a login token has expired? |
| `/mode plan` | How would you test expired tokens without relying on the current date? |
| `/mode code` | Fix the login test and run it. |
| `/mode review` | Check whether the fix still covers expired tokens. |

The normal view marks your prompts separately from replies. The compact turn
card shows the outcome; use `/summary` for files, command exits and budget use,
`/changes` for edits and `/tools` for command output. Some model-picker and
add-on labels are in Portuguese; the interface is not fully translated.
Vain saves session history in SQLite. Open `/sessions` to revisit a conversation
or `/resume` to continue an unfinished turn. If a command was interrupted,
check its outcome before deciding whether to run it again.
Use `/history` to search session activity, `/report` for sanitized counts from
the loaded transcript and `/checkpoints` or `/fork` to copy a conversation
through a completed turn, without copying files or grants.

## Extend Vain

- [Build a portable add-on](add-ons.md) with `@vain/sdk`. To try an existing one, open `/addons` in a personal or work profile, choose **Procurar add-ons incluídos · offline** and review the manifest, digest and requested grants before installing. Try `vain-docs` for a Markdown draft from JS/TS without writing files.
- Author add-ons offline without a profile or state: `vain addons template` emits starter JSON, `vain addons pack < input.json` writes an archive to stdout and `vain addons validate FILE.vain-addon` checks a bundle.
- Use [skills](#skills) for reusable instructions or [local MCP tools](#local-mcp-tools) to connect a trusted process. Neither is an SDK add-on.
- [Follow a file request through four C4 diagrams](https://cosmosdesigner.github.io/vain/sdk.html) and see what happens if you revoke access.
- [Embed the experimental runtime](release.md#experimental-headless-runtime) in your own app. Use `createEngine` for one turn or `createOrchestrator` for dependent tasks.

### Skills

At launch, Vain looks for `<name>.md` and `<name>/SKILL.md` in both the
global skills directory (`~/.vain/skills` by default, or `DIR/skills` with
`--state-dir DIR`) and the project's `.vain/skills`. The project copy wins
when names collide. Restart Vain after changing files.

Use `/skill` to list and toggle skills, or `/skill NAME` to toggle one
directly. A manually active skill applies to subsequent submitted model
turns until toggled off or Vain exits. Even when inactive in the picker,
a skill matches automatically if the prompt contains its name or a `when`
keyword (case-insensitive substring matching). The optional YAML frontmatter
supports `name`, `description` and `when`. See the versioned
[Conventional Commits skill](.vain/skills/commits.md): `/skill commits`
activates it manually, and a prompt containing `commit` can match it
automatically. It guides the wording; it does not run Git.

Skills work in all profiles. They are instructions appended to the request,
not executable code or permissions. Review workspace skills before using an
unfamiliar repository: they can influence the model without a manual toggle
and may be included in an approved remote request. Do not put secrets in them.

### Local MCP tools

Configure local MCP stdio servers under `mcp.servers` in the private Vain
`config.json` outside the workspace (default `~/.vain/config.json`). There is
no TUI setup, server discovery, or HTTP/SSE transport for this integration.
Restart after editing. Only the tool names, descriptions and schemas you
allowlist are exposed. Use a tool-capable model in Code mode with a bound
`personal` or `work` profile that does not disable commands. An unbound
workspace and Ask, Plan or Review do not expose MCP tools.

For a no-dependencies example, save this as `echo-mcp.mjs` in a trusted
directory outside the workspace. It only returns the supplied text; it does
not modify files or use the network.

```js
import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin });
const reply = (id, result) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");

for await (const line of lines) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    reply(id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "vain-echo", version: "1.0.0" },
    });
  } else if (method === "tools/call" && params.name === "echo") {
    reply(id, { content: [{ type: "text", text: params.arguments.text }] });
  }
}
```

In your private config, keep your existing `models` and profile settings and
merge in the `mcp` section below. Replace both example paths with absolute
paths to your trusted Node executable and the script. `models` is required;
the empty array shown here is a minimal config, not a model setup.

```json
{
  "models": [],
  "mcp": {
    "servers": [
      {
        "id": "demo",
        "command": "/absolute/path/to/node",
        "args": ["/absolute/path/to/echo-mcp.mjs"],
        "allowlist": [
          {
            "name": "echo",
            "description": "Echo a short plain-text message.",
            "inputSchema": {
              "type": "object",
              "properties": { "text": { "type": "string", "minLength": 1, "maxLength": 80 } },
              "required": ["text"],
              "additionalProperties": false
            }
          }
        ]
      }
    ]
  }
}
```

With a suitable model selected and `/mode code` active, ask it to call
`mcp_demo_echo` with `{"text":"hello"}`. The approval identifies tool `echo`
and server `demo`; check it before accepting. Every call needs explicit
approval, even with `/permissions 0`; `/permit` cannot approve MCP calls.
Vain starts the process on the first approved call, with the workspace as its working directory and
literal arguments, not a shell. The process inherits the host environment and
is **not** sandboxed by Vain. Only configure executables and scripts you trust.
Results are bounded, untrusted text and may be included in later model requests.
`mcp_unconfirmed_result` does not mean no effect happened. Vain does not
automatically replay the call.

## Terminal and configuration reference

<details>
<summary>Keyboard shortcuts and everyday commands</summary>

| Action | Key or command |
|---|---|
| Send prompt / queue a follow-up | `Enter` |
| Add a line to the draft | `Ctrl+J` or `Alt+Enter` |
| Choose a model / return to Auto | `Ctrl+T`, `/models`, `/pin KEY`, `/auto` |
| Browse saved sessions / resume | `Ctrl+R`, `/sessions`, `/resume` |
| Inspect technical history / tools / edits | `/details`, `Ctrl+D` or `/tools`, `/changes` |
| Continue a paused queue / drop its oldest item | `/go`, `/drop` |
| Allow or deny an approval | `Ctrl+Y`, `Ctrl+N` |
| Inspect approval details | `Ctrl+O` |
| Manage prompt exemptions / reusable instructions | `/permit`, `/skill [NAME]` |
| Show all shortcuts | `/help` |
| Exit | `/quit` or `Ctrl+C` when idle |

Use `vain --help` for startup options. Full UI behavior, configuration details,
profiles, approvals and recovery are documented in
[Vain daily interface](daily-interface.md).

</details>

<details>
<summary>Local model catalogue and profiles</summary>

Vain keeps configuration and session state in a private `~/.vain` directory,
outside the workspace. For an explicit catalogue, start with the example:

```sh
mkdir -m 700 -p "$HOME/.vain"
cp -n /path/to/vain/vain.config.example.json "$HOME/.vain/config.json"
```

Edit `config.json` to match a model actually served on your machine, its
effective context size, and capabilities you have tested. The example uses
Ollama at `127.0.0.1:11434`; it is not a universal model or capability claim.
For a served llama-server or Splash model, set `runtime` to `llama-server`
or `splash` and use the listener origin as `endpoint` (numeric loopback for
local inference; no `/v1` suffix). The default origins are
`http://127.0.0.1:9931` and `http://127.0.0.1:8000`, respectively. Use the
actual served model ID. Never copy credentials into the catalogue or a shared
example.

To opt into a profile:

```sh
vain --profile personal
# or:
vain --profile work
```

The binding is remembered; Vain will not silently switch it later. Local-mode
sessions are kept separate from both profiles. Use `--state-dir DIR` if you want
a different private state directory.

</details>

<details>
<summary>How Vain selects a model</summary>

Treat an installed or listed model as **discovered**. A successful response or
synthetic function round trip establishes **protocol compatibility** for the
operation tested, not coding ability. **Task validation** is operator evidence for
specific capabilities (`read`, `edit`, `run`). Auto filters by those capabilities
and effective context, then prefers a usable local model (keeping the previous
eligible local route where possible). A pin never falls back to another model.
In `/models`, **instalado (não validado)** is an Ollama trial, **compatível · não testado**
is not task validation and **verificado (read+edit+run)** lists the capabilities
recorded in the catalogue for that model (the actual list can be shorter).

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

</details>

<details>
<summary>Permission levels and approval prompts</summary>

Use `/permissions` in the TUI. The tier applies to this launch and resets to 2
on restart or when binding a workspace to a profile.

- `/permissions 2` (default): review every remote send and any commands or
  writes that require approval under the active profile.
- `/permissions 1`: approve a remote destination and model once for the current
  conversation, including subsequent prompts, history and tool results. Tool
  prompts are unchanged. Changing conversation, reconnecting, changing ChatGPT
  settings or selecting a tier clears the remembered approval.
- `/permissions 0` (YOLO): after confirmation, automatically approve eligible
  remote sends, commands and writes across conversations. Commands may change
  files or run programs without further notice. Only use in trusted workspaces.

Use `/permit` to add or remove executable names (not arguments) for the active
bound profile. The profile must have a section in the private config, such as
`"profiles": {"personal": {}}`. The wizard saves `allowedCommands` and applies
it immediately. In `personal`, if the list is absent, the defaults are `git`,
`ls`, `find`, `pwd`, `cat`, `grep`, `head`, `tail`, `wc`, `sort`, `uniq` and
`diff`. An explicit list replaces the defaults; clearing it leaves no
exemptions. `work` has no default exemptions; unbound `local` has no `/permit`.

The list skips prompts by command name, not by subcommand or arguments:
allowing `git` is not limited to `git status`. It does not enable commands
in inspection-only modes or when commands are disabled, and does not change
the command mode. `work` and unbound `local` cannot opt into unsandboxed
`personal` command execution. The `personal` profile defaults to that command
mode; select `restricted` or `disabled` in its config if needed.

No tier enables a blocked destination, disables a sandbox required by the
profile, grants add-on scopes, auto-approves MCP calls or retries a command
with an unknown outcome without a decision.

</details>

<details>
<summary>Turn budgets and context</summary>

The defaults are 48 model rounds, 128 tool calls and 30 minutes of active time
(excluding human decisions). Repeated tool results without new evidence can
stop a turn sooner. Set `turnBudget.modelRounds`, `turnBudget.toolCalls` or
`turnBudget.maxActiveMs` in the private config for new turns; `/resume` uses
the recorded budget. Use `/summary` for counts and `/recover` after a block.
`context_budget` is separate: the request plus response reserve does not fit
the model's estimated context. Narrow the task, start a new conversation or
choose a model with more context.

</details>

<details>
<summary>OpenAI sign-in and tool support</summary>

OpenAI is an optional remote backend. In the TUI, bind the workspace to
`personal`, then use `/chatgpt` to enable remote inference and enter or generate
a stable host ID. Changes apply immediately. To sign in, open `/models` and
select **Ligar conta ChatGPT**. Keep `work` local-only for the daily pilot;
although it supports explicit remote configuration, no cloud test is required
for either `work` or the unbound `local` profile.

After sign-in, choose a discovered model marked **adicionar (só chat)**.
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

</details>

<details>
<summary>OpenRouter configuration</summary>

OpenRouter is an optional remote backend that runs through your own API key;
there is no OAuth or browser sign-in. Bind the workspace to `personal` or
`work`, then enable remote inference and enter your key. In the TUI, open
`/models` and choose **OpenRouter · discover models** to list the models your
key can access. Vain lists model IDs from the OpenRouter model API; the key
itself is never displayed.

To add a model, pick a discovered entry marked **adicionar (com tools)**. Enter a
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

</details>

<details>
<summary>Execution safeguards and add-on permissions</summary>

- Ordinary startup does not contact a provider, scan the whole repository or
  start an add-on runtime or MCP server. It does read the two skills locations.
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

</details>

## Development

Run these commands from the Vain checkout.

```sh
pnpm run typecheck
pnpm run test
(cd packages/sdk && node --run test)
pnpm run eval
```

`pnpm run test` builds the project and runs the root Node test suite. The SDK
consumer test separately compiles the SDK and its TypeScript consumer, then
tests the public SDK exports and the bundled word-count example. Run
`node --run build:consumer` from `packages/sdk` to compile without running the
test. Both SDK commands use Node 24 and the TypeScript compiler already
provisioned at the repository root; they do not invoke a package manager.
`pnpm run eval` runs the scripted coding evals.

### SDK quickstart

With Node.js 24 and the checkout dependencies provisioned, build the
word-count add-on, which requests no file, process or network access:

```sh
cd packages/sdk
node --run build:consumer
node .consumer-build/examples/word-count.js > word-count.vain-addon
node --run test
```

In an external ESM TypeScript project, use the `vain-sdk-<version>.tgz` from a
verified Vain release. Import types and validators from `@vain/sdk`, the bundler
from `@vain/sdk/bundle`, JSON schemas from `@vain/sdk/schemas` and the optional
in-memory test harness from `@vain/sdk/testing`. See the [SDK guide](packages/sdk/README.md)
and [portable add-on format](add-ons.md#portable-sdk-1).

SDK 1.x minor releases may add public exports without breaking the existing
root, bundle and schema contracts. `/testing` is an additive, **experimental**
authoring API and can change between minor versions. Pin the exact SDK version
you tested and review changes before upgrading. The package version is separate
from the portable manifest's `sdkVersion: 1`. The harness runs trusted callbacks
in-process; it is not the Vain sandbox or a replacement for host integration tests.

### CLI checks

After building, use `node build/terminal/cli.js doctor --offline` from the
checkout (or `vain doctor --offline` from the intended workspace with an
installed CLI) for read-only onboarding checks without provider calls. Run
`pnpm run baseline:offline --samples 30` from the checkout for a report on CLI
`--help` startup, not interactive readiness. See [daily interface](daily-interface.md#offline-quick-start-and-project-baseline)
for the limits of both commands and [runtime metrics](runtime-metrics.md) for
orchestration counters.

The POSIX terminal replay can also be run against the built CLI:

```sh
TEST_TMP=$(mktemp -d)
python3 tests/terminal-replay.py build/terminal/cli.js --temp-dir "$TEST_TMP" --launches 1
```

See [the acceptance matrix](acceptance-matrix.md) and
[development plan](coding-harness-development-plan.md) for project status and
design context.

<details>
<summary>Run the offline quality gate on macOS</summary>

On macOS, with Node 24, pnpm, Python 3 and the checkout's dependencies already
available, run one command from the repository root:

```sh
node scripts/quality.mjs
```

The gate stages the selected source and checks in a private, canonical temporary
directory, then runs `pnpm run typecheck`, `pnpm run test` (including build),
`node --run test` from `packages/sdk` as a required offline stage, `pnpm run eval`,
release packing, the required packed SDK consumer, CLI smoke and two required
offline PTY replays. The SDK smoke extracts the separate `vain-sdk-<version>.tgz`
under an external ESM project's `node_modules`, with only provisioned SDK
dependencies. It compiles the staged consumer and word-count example against the
shipped declarations, then runs the emitted tests against the shipped JavaScript
with network denied. No SDK sources, checkout package self-resolution, installs
or downloads are used by this smoke.
The release replay checks caller lookup, test repair, restarting after
interrupted verification, and SQLite v1 migration and backup restore using a
compatibility fixture (not a previous Vain binary). Locally all CLI checks
use the extracted tarball and already provisioned dependencies;
the installed package smoke is `SKIP`. The local command does not install anything.

The hosted PR code-review workflow runs static type checking and the
architectural boundary checks. The heavier offline and native platform quality
workflows are started manually. They provision Node 24 and pinned pnpm 10.x
dependencies with `pnpm install --frozen-lockfile --ignore-scripts`. The offline
quality job runs on macOS with real `sandbox-exec`. The native platform
workflow runs on a macOS, Linux and Windows matrix:
Linux provisions system Bubblewrap and `prlimit`; Windows compiles the native
helper with MSVC. The offline workflow uses the packed CLI in an equivalent
installed layout under a disposable prefix, without running the release
installer or testing fresh package resolution. The native workflow builds and
packs on all three platforms and exercises the installer and CLI lifecycle on
POSIX; the Windows installer, ConPTY and native security smoke is opt-in via
`ENABLE_WINDOWS_NATIVE_SMOKE`. These workflows do not publish or use user
state. Offline PTY traffic uses scripted loopback fixtures, not a live model.

The offline gate summary distinguishes `PASS`, `FAIL` and `SKIP`. Required failures, missing
or skipped cases (including handoff, the offline paired-baseline checks and
scripted evals), and unavailable required stages make the gate exit nonzero.
Files matching `tests/*.test.mjs` cannot be silently dropped from staging.
On macOS, the only accepted test skip is the
negative test for execution on an unsupported POSIX platform; the real sandbox
test must pass. Live models and clean package installation are explicitly `SKIP`,
never inferred from offline results. A local `PASS` is not a PR status, and a
passing PR code-review job is not evidence that the manual gates ran.

The summary emits `TREE_ID` as 64 lowercase SHA-256 hex characters, with `HEAD`
and `DIRTY` separately. Use the hex value (without `TREE_ID=`) when recording
paired evidence; it identifies the bytes actually staged, not the commit or a
model result. The digest includes relative paths, executable flags and file
bytes from [the input allowlist](scripts/gates-tree.mjs), including eligible
uncommitted and non-ignored untracked changes. It excludes dependencies,
builds, credentials, real configuration/state and unrelated workspace files.
Do not put private data in public source inputs. The gate removes its temporary
workspace on completion.

</details>

## Further reading

- [Daily interface and configuration](daily-interface.md)
- [Installable add-ons and SDK](add-ons.md)
- [Release, install, upgrade and rollback](release.md)
- [Experimental headless runtime](release.md#experimental-headless-runtime)
- [Runtime pilot](runtime-pilot.md)
- [Acceptance matrix](acceptance-matrix.md)
- [Terminal benchmarks and test conditions](cutover-report.md)

## License

No license file is currently included in this repository. Do not assume that
the source is available under an open-source license until one is added.
