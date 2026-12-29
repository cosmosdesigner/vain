# Vain daily interface

Build with `pnpm run build`. Run `node /path/to/vain/build/terminal/cli.js` from
the target workspace, or use `vain` when the package bin is installed. `vain --help`
describes startup flags. Node 24 was used in development (`node:sqlite` and an
interactive terminal are required). No Git repository or add-ons are required.

An unbound workspace opens in local mode without a profile prompt or provider
request. With a local Ollama daemon running, use `/models` to pick an already
installed model without writing JSON. These models are tried only when selected
explicitly and are labelled unverified. Local mode has no cloud or add-ons;
commands require approval and restricted execution.

For an explicit model catalogue, use `vain.config.example.json` as a starting
point for `config.json` in the private `~/.vain` directory (`0700`) outside the
workspace. `--state-dir DIR` selects a different private directory. Check
serving origins, model IDs, effective context and tested operations for your
deployment. Configuration is read once per launch. Do not put credentials in
this file. Use `/profile` or `--profile` if you want to bind `personal` or `work`.
Vain remembers that binding, keeps the session namespaces separate and refuses
to silently change it.

- The default history shows your messages on the right and model responses on
  the left, without technical logs. Recent operations appear above the composer:
  the tool, target, approval state, elapsed time while running, and result.
  Tab focuses the list, arrows move and Enter opens arguments, a diff or output;
  click or tap an operation when pointer input is available. The list collapses
  after a completed turn. If a turn fails or blocks, its last observed tool
  failure remains inspectable (it need not be the cause of the turn outcome).
  On resume, an unrecorded command outcome is shown as unknown, not as running.
  Headings, unordered lists and
  fenced code are formatted in the terminal. PgUp/PgDn scroll; End returns to
  the latest response while browsing. Enter sends; Ctrl+J or Alt+Enter adds a
  line. Bracketed paste keeps newlines.
- In the default view, scroll the answer pane with the wheel or drag inside it.
  Touch gestures work only if the terminal translates them into pointer events.
  PgUp/PgDn remain available when the terminal does not forward the gesture.
- On a touch terminal, start with `vain --scrollback` to put whole responses in
  the terminal's native history instead of the full-screen view. Swipe to read
  older text. Responses are printed when processing settles, rather than
  streamed on screen. This uses the terminal's scrollback limit and leaves
  responses visible there after exiting Vain. Use `/details` to browse older
  pages of saved sessions inside Vain.
- `/details` toggles technical history with prompts, routing, tool activity and
  turn outcomes. `--details` starts in that view. In technical history, Tab,
  arrows and Enter focus, select and expand rows.
- Ctrl+P or `/actions` opens the action palette. Type to filter by name,
  command or shortcut, use arrows to select, Enter to open and Escape to
  return to your draft. It does not replace a pending approval.
- Ctrl+T or `/models` opens the picker. `/pin KEY` or `--model KEY` selects a
  model; `/auto` returns to automatic selection. Pins apply to this invocation.
  Changing the pin during a turn affects only the next turn. `/config` shows
  the config path, profile and last diagnostic.
- Ctrl+D or `/tools` opens tool results; `/changes` lists edits in the loaded
  transcript. Scroll detail with arrows or page keys; Escape returns to the
  same draft and history position. Older history loads on PgUp at its boundary.
- The turn card shows the recorded outcome, changed files, command exits and
  tool failures. `/summary` opens the full card for the loaded turn. A command
  exit is not a claim that tests ran or passed; partial history is marked.
  New turns record elapsed and active time, model/tool/approval time, first
  model output, repeat inspections, recoveries and reported token counts.
  Open the completion row in `/details` to inspect these counters there as well.
- `/context` reads the latest actual request recorded in the loaded conversation
  without contacting a provider. It shows the byte-based estimate (not a token
  count), effective budget and response reserve, tool definitions, system
  and user instructions, history/results and framing, and evidence covered by
  compaction.
  Provider-reported tokens are shown separately when available.
- A smaller-context handoff keeps user instructions, decisions, edits and failed
  checks, and retains a recent call/result pair when it fits. If no pair fits,
  the request explicitly marks compaction and carries the recorded facts; the
  original history stays local. If those facts cannot fit with the configured
  tools and reserve, choose a larger-context model before retrying.
- Ask “Show me the contents of `index.html`” or “Mostra-me o ficheiro `index.html`”
  to preview a text file directly in the conversation. Quote paths with spaces.
  For the next page, say “Show `index.html` from line 201”. `/show PATH` remains
  an explicit shortcut. Code and markup are displayed literally, not executed or
  sent to a model. The preview
  shows its line range and uses the same path and size limits as `read`.
  This local preview is not saved with the model's session.
- Approval displays the operation and its scope. Ctrl+Y allows once at tier 2;
  at tier 1 a remote approval also covers later sends to that model and destination
  in this conversation. Ctrl+N denies; Ctrl+O reopens the details. For an unknown command outcome on resume,
  Ctrl+Y requests a separately approved retry; Ctrl+N skips it. Escape dismisses
  detail first, otherwise interrupts; Ctrl+C interrupts an active turn directly
  and exits when idle.
- Enter during a run queues a follow-up. The queue is FIFO, released at
  successful turn boundaries. Interrupted/blocked runs pause queued work; use
  `/go` to continue or `/drop` to discard the oldest queued request. Drafts and
  queues are in memory; completed events and edits survive process exit. The
  footer shows live state, queue count, and model/provider when space allows.
- `/steer MESSAGE` guides the active turn without adding a follow-up. Guidance
  is recorded in order at the next model round and subject to normal provider
  approval. It does not change operations already in flight or their approvals.
  Resolve a pending decision before steering, or interrupt to stop an operation.
  If there is no next round, Vain reports that the queued guidance was not applied.
- During a coding turn, the live status shows the model round, elapsed time,
  and time waiting for the first visible model event of that round. `/tools`
  puts the recorded outcome and exit or error code before the command text;
  output on stderr alone does not imply failure.
- Ctrl+R or `/sessions` opens saved conversations for this workspace and profile.
  Unfinished sessions appear first; each group is ordered by latest turn. Type
  to filter by state, model, or ID. Use `/resume` to recover an unfinished turn on its
  original backend. A cancelled turn is finished, not replayed; send a new
  follow-up to rerun checks. No external effect is replayed merely by browsing.

Auto uses local task rules (read, edit, verify), preferring a still-eligible local
model and then catalogue order, intended to reflect benchmark results. It
requires tested capabilities, context fit and on-demand availability. A model
selected from the installed Ollama list in local mode is an explicit trial, not
an Auto candidate; Vain requests an 8192-token context and rechecks the digest
before inference. Select it again after restarting to reopen its unfinished
turns. Digests are not inferred from model names: use
the optional `digest` field to check the Ollama model identity at discovery.
Ollama receives the configured `num_ctx`; for llama-server, record the actual
server context and chat template in your evidence. Vain does not run inference
to discover capabilities or classify requests.

The optional `turnBudget` object applies to new turns:

| Key | Default | Scope |
|---|---:|---|
| `maxActiveMs` | `1800000` | Active time; excludes human decisions and time between launches |
| `providerIdleMs` | `300000` | Wait for provider output or meaningful stream activity |
| `toolTimeoutMs` | `60000` | Cooperative cancellation deadline for a non-`run` tool |
| `commandTimeoutMs` | `120000` | `run` deadline; cleanup and exit reporting still happen |
| `modelRounds` | `16` | Includes a last round reserved for a text-only summary |
| `toolCalls` | `32` | A batch that would exceed this is not executed, even in part |
| `maxStagnantRounds` | `4` | Consecutive evaluated tool rounds without new evidence before a text-only conclusion |
| `repeatFailures` | `2` | Identical failed calls before stopping |

An explicit `timeoutMs` retains the legacy wall-clock deadline, including
approval waits, and cannot be combined with `maxActiveMs`. `/resume` uses the
recorded budget; active time is persisted at operation boundaries and
approximately every second while running. After abrupt termination only the
unrecorded tail can be lost. An explicit wall-clock budget keeps its original
per-invocation semantics on resume; operation-specific timeouts only shorten
it if explicitly set.

An exhausted budget or a stagnant loop can produce a partial response
without tools. Vain compares returned evidence across rounds, so alternating
reads and searches or changing a query without changing the results does not
hide a loop. New read ranges, confirmed edits and rerunning a check after an
edit can count as progress. The tracker keeps bounded, turn-local comparison
history; it does not add file contents to diagnostics. The turn is still
blocked, and Vain can summarize recorded
outcomes locally even if the model stalls. A missing read during exploration
can be recovered by a different successful read when the missing filename
was not named in the request. Failed commands, denied access and unknown
write outcomes are not cleared by unrelated successful tools.

Remote destinations are blocked by default and always blocked in local mode.
Setting `allowRemoteInference: true` in `personal` or `work` allows HTTPS candidates.
By default, each request requires consent to the displayed destination and outbound context.
In the TUI, `/permissions 1` remembers an approved remote model and destination for
the conversation; `/permissions 0` confirms automatic sends, commands and writes
for this launch. `/permissions 2` restores the default.
Changing backend happens only at a turn boundary (paired historical calls and
results are carried together in portable history). OpenAI uses the existing
adapter and requires an eligible login and its matching `openAIHostId` under
the active profile. Milestone 6 does not implement login, Keychain migration
or account management. A successful discovery is not evidence that editing
works. No provider, repository scan or add-on runtime starts on ordinary launch.

`--metrics` prints credential-free counters and provider timings on exit.
`headersMs` is the HTTP wait to response headers (not raw TCP connect time);
`firstOutputMs` is time to first *visible* text or complete tool call per
observed round, and `ollamaLoadMs` is server-reported load time when available.

Use `/addons` to inspect installed packages, change profile grants, or install a
local bundle. See [Installable add-ons](add-ons.md) for the archive format and
the CLI equivalent. `addonRunnerStarts` counts actual guest worker launches.

## Milestone 6 verification

Target: Apple M5 Pro (arm64), 48 GiB, macOS 27.2.1, Node 24.22.1, pnpm
12.29.0, npm 11.19.1, Python 3.9.6. `pnpm run typecheck`, `pnpm test`
(includes build: 43 passed, one non-macOS check skipped), and
`pnpm exec tsc -p packages/sdk/tsconfig.json` passed. No lint script or lint
configuration is present. The packed bin's `--help` and the POSIX PTY replay
passed.

| Packed bin measurement | Samples | Result |
|---|---:|---|
| Spawn to first rendered key, first use with no profile binding | 1 | 211.33 ms |
| Spawn to first rendered key, warm filesystem, Auto and pin alternated | 30 | p95 **175.73 ms** (165.11–176.90 ms), target ≤300 ms |
| Key to rendered echo with a noisy subprocess | 33 | p95 **20.59 ms** (max 23.12 ms), target <50 ms; **0 lost** |
| Startup HTTP attempts, configured provider offline | 31 launches | **0** (independent Undici observer; also observed after config load) |
| Routing inference, DTO turns via local wire fixture | 2 turns | **0**; one GET model discovery and four POST inference requests *within* each turn |

First use is a clean Vain state directory; filesystem caches were not purged.
The PTY replay used a saved journal of 420 turns (1,680 events), streamed a
model answer while queuing a follow-up, and ran a noisy subprocess. Portuguese
input, multiline paste, cursor insertion, the same history anchor, approval
and expanded output survived resize and interruption; the already-completed
edit and its diff were visible after relaunch. The replay recovered an
unfinished approval on the original backend under a different pin, with one
command effect. Normal exit restored cooked input, bracketed paste and the
alternate screen; uncatchable SIGKILL itself cannot restore the terminal.

Both routed DTO runs used the real Ollama adapter against a deterministic
loopback wire fixture. The workspace changed in exactly four expected files,
kept the pre-existing note, passed in-turn `npm test` and passed independent
checks of both consumers. To repeat with an actual Ollama model, provision
Ollama and install a tool-capable `qwen3.5:9b` at `127.0.0.1:11434`, then add
`--live-only --live qwen3.5:9b` to the replay command below. The DTO replay
only approves the exact command `npm test`.

Ollama 0.40.19 with `qwen3.5:9b` also passed both modes on separate clean
copies: exactly four expected files changed, original user note unchanged,
`npm test` exited 0, and the independent consumer assertions passed. Each
turn made one discovery GET and 13 inference POSTs; none classified the
route. The first run with a 120 s wrapper timed out; the successful packed
run used `turnBudget.timeoutMs: 480000` (20 model rounds) and a longer wrapper.
The live run preceded the final recovery-output display correction; the
complete deterministic packed replay was repeated after that correction.

| First live model round | Response headers | First visible output | Ollama model load |
|---|---:|---:|---:|
| Auto | 1,240.72 ms | 2,989.21 ms | 611.51 ms |
| Pinned | 74.28 ms | 2,199.44 ms | 0.56 ms |

Real llama-server and OpenAI runs are unverified here; their protocol tests
and a synthetic cloud-consent test passed. To test llama-server, serve a
tool-tested model and template on numeric loopback, set its `llama-server`
catalogue entry to the actual endpoint, model ID and context, and repeat the
DTO fixture prompt in a clean personal workspace. For OpenAI, first provision
an eligible account in the existing adapter with the matching host ID; add the
tested model and enable `allowRemoteInference` in the active profile. Use
only the synthetic fixture and review the outbound context before each allow
decision. Node 26 packaging is for the planned release environment; rerun the
same checks under Node 26 when it is provisioned on this Mac.

Reproduce without installing globally (choose a private test directory outside
the workspace):

```sh
pnpm run typecheck
pnpm test
pnpm exec tsc -p packages/sdk/tsconfig.json
# Set TEST_TMP to an existing private temporary directory.
PACK_DIR=$(mktemp -d "$TEST_TMP/vain-pack.XXXXXXXX")
npm pack --ignore-scripts --silent --pack-destination "$PACK_DIR" > "$PACK_DIR/tarname"
tar -xzf "$PACK_DIR/$(cat "$PACK_DIR/tarname")" -C "$PACK_DIR"
cp pnpm-lock.yaml "$PACK_DIR/package"
pnpm --dir "$PACK_DIR/package" install --offline --prod --frozen-lockfile --ignore-scripts
mkdir "$PACK_DIR/bin"
ln -s "$PACK_DIR/package/build/terminal/cli.js" "$PACK_DIR/bin/vain"
"$PACK_DIR/bin/vain" --help
python3 tests/terminal-replay.py "$PACK_DIR/bin/vain" --temp-dir "$TEST_TMP" --launches 30
```
## Installed product knowledge

Ask “Quem és e como mudo de modelo?” or “How do I switch models?” in the
composer. `/pin KEY` selects a candidate; “E agora?” distinguishes this from
the last observed model. “Porque escolheste o anterior?” refers to the last
work turn, not the help question. These local replies stay in the current
view, not SQLite or the model transcript. After a restart, observations may
be unavailable. Context remaining is the routing preview estimate, not usage.
Use `manual sdk`, `manual auto` or `manual models` to request one topic.

Set `VAIN_SELF_KNOWLEDGE=0` before launch to disable automatic resolution and
mixed-request enrichment. Basic identity, secret refusal and explicit SDK
queries remain. A trusted host passes a session-bound `Inspector` to
`vain_inspect(reader, { scope: "model" })` or
`vain_inspect(reader, { topic: "models" }, "pt")` from `@vain/sdk`. This does
not add a guest capability. No query accepts a session ID or filesystem path.
### Continuing partial work

Use `/continue` after an execution budget, provider idle timeout, stagnant
investigation, missing final answer, or incomplete required check stops a turn.
It starts a linked turn in the same session with a
fresh budget and keeps the original turn unchanged. `/resume` still recovers
an active turn. Continuation refuses unconfirmed side effects; use `/models`
to select a backend for the new turn. Normal provider and tool approvals apply.

For work with an explicit acceptance check, add a line to the original request:
`` Verify src/widget.ts,tests/widget.test.ts with `node --test tests/widget.test.ts`. ``
List the workspace-relative text files the check covers and depends on. Use
literal, whitespace-separated arguments and run from the workspace root; Vain
does not interpret shell syntax. The command still requires normal approval.
Use at most eight checks with at most eight paths per check.
Without a declared scope, a command exit is recorded but does not verify edits.

`/summary` separates recorded changes, scoped verification, and interrupted
work. Checks apply only to the scoped file contents and versions observed at
execution; later edits can make a passing check stale. A failed check is not a
cancelled check, and an unknown effect must be inspected before trying again.
Verification does not certify unlisted dependencies or external effects.

Identical successful inspection groups in a read-only stretch can be omitted
from the model request. The complete journal remains available locally.
Inference to an already allowed destination can retry a transient failure
before any model output, within the turn's deadline. A destination requiring
per-request disclosure approval is not retried automatically.
An explicit context-limit rejection can trigger one more tightly compacted
round, subject to the same budget and its own disclosure check.

Consecutive built-in `read` and `search` calls can execute together (up to
four), with ordered results. Writes, commands and add-ons remain barriers.
Set `turnBudget.parallelReads` to `1` for sequential execution.
