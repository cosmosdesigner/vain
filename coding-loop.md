# Milestone 4 · Coding loop

The client entry point is `createCodingApplication` in `src/host/coding-application.ts`. One application binds a trusted workspace, profile, provider and optional `SessionStore`; it accepts one active `runTurn` at a time. Pass the session ID, model ID, instruction, `AbortSignal`, an `onEvent` observer, and an asynchronous `approve` callback. Approval receives the concrete target. In ephemeral mode, no callback or any answer other than `allow` denies a pending request; durable turns can pause and resume. Only the trusted host chooses the profile. Terminal statuses are `completed` (final model answer with no outstanding tool failures), `blocked`, `failed`, and `cancelled`. A model's answer is not independent proof that its changes or claims are correct; inspect the recorded tool results.

The default turn budget is 16 model rounds, 32 tool calls, 180 seconds, and a stop after two identical failures. Override any of these in `runTurn({ budget: ... })`. A tool batch is held until provider completion; invalid calls return errors, and a truncated or incomplete model response cannot dispatch a tool. Calls execute sequentially. The store records approvals, intent before execution, and results linked by call ID. See [durable sessions](durable-sessions.md) for restart, reconciliation and compaction.

## Workspace and policy

| Tool | Scope and result |
|---|---|
| `read` | Workspace-relative UTF-8 excerpts with range, truncation and the full-file hash. |
| `search` | Bounded listing or literal search. Skips VCS metadata, dependency directories, common credential paths and links; not a Git ignore engine. |
| `patch` | Exact unique replacement with the read hash, or atomic create-if-absent. Returns the before/after hashes and replacement diff. Existing UTF-8 BOM, uniform CRLF and file mode are preserved. |
| `run` | Launches a named executable without implicit shell, in the scoped working directory. Journals stdout and stderr separately, with bounded output, the exit code and signal. Every command needs explicit approval. |

Work sessions only send requests to local numeric loopback endpoints; remote personal inference requires both trusted configuration and turn approval. Optional profile capability grants can narrow workspace and command access; user approval cannot override host denial.

Personal commands are not sandboxed unless configured as restricted. Work commands use the macOS Seatbelt wrapper, with workspace reads and runtime access but no ordinary file writes or network. Restricted mode never falls back to unrestricted execution. Command cancellation targets the POSIX process group and escalates to `SIGKILL`; deliberately detached descendants that leave that group are outside this guarantee. File guards reject links and stale preimages and recheck before replacement; they cannot provide a portable atomic compare-and-swap against an adversarial filesystem writer during the final rename.

## Daily routing

Auto prefers an eligible local route, keeping the previous route within its local/remote tier when it still qualifies; otherwise it follows catalog order within that tier. A pin never falls back to another model. Auto requires catalog task evidence for the requested capabilities; explicitly pinned chat-only, function-protocol and local trial models keep their separate eligibility rules. Context headroom is estimated from the existing context budget and must be finite and non-negative before any availability probe.

To opt into evidence ranking, add `measurements` to individual task-validated `models` entries in `config.json`, for example `"measurements": [{"capability": "read", "attempts": 10, "successes": 9}]`. Use aggregate counts for the configured model and comparable offline tasks; each record must name a unique capability already in that model's `tested` list. Counts must be safe integers, with positive attempts and successes from zero through attempts. These operator-supplied counts do not validate new capabilities.

After checking the previous local route, Auto ranks the remaining local alternatives only when at least two pass the task and context filters and **all** of those alternatives have measurements for **every** required capability. It tries the highest unweighted mean of per-capability success rates first, breaking ties by total attempts, then catalog order. Otherwise catalog order still applies. The ranked route reason names the required capabilities, mean and sample count. This is a comparison of the supplied offline samples, not a measured live improvement; normal availability checks still apply in selection order. Pins and remote fallback are not ranked by measurements.

Local-only routing rejects remote candidates before context estimation or metadata probes, even if a remote model is pinned. This is a destination policy, not a sandbox for the local server. Inferred ambiguous requests in the daily host are labelled **Ask, local only**: they cannot silently promote to Code or a remote route. Choose an explicit `/mode` if that restriction is not appropriate. Continuation and resume keep the original binding. Routing otherwise uses GET metadata, not inference or token refresh; remote inference still requires the existing outbound approval. A provider failure after selection does not switch destinations.

Route diagnostics show up to three rejected candidates with model keys and fixed reason categories (including missing capabilities where applicable), plus the total number rejected. The same bounded evidence is available on selection errors and successful route notifications. Provider error text is not copied into these diagnostics. Skipped counts still feed the existing turn inspection; no new model calls, benchmark claims or ranking metrics are introduced.

## Verification

Run in the existing development environment (Node 24+ for the fixture; the planned distribution targets Node 26):

```sh
pnpm run typecheck
pnpm test
pnpm exec tsc -p packages/sdk/tsconfig.json
node tests/live-dto.mjs qwen3.5:9b
```

The last command requires the built application and an existing tool-capable Ollama model at `http://127.0.0.1:11434`; it creates and prints a fresh temporary fixture path. For llama-server, use `node tests/live-dto.mjs MODEL llama http://127.0.0.1:9931` with a server and tool-call-compatible template. These checks do not log in to OpenAI. The acceptance verifier checks the four exact changed paths, preserved user note, successful in-turn `npm test` after the final patch, and independent behavior of both consumers with and without locale.

On macOS 27.2.1 arm64 with Node 24.22.1, the suite passed 20 tests (one non-macOS check skipped). The restricted work test ran `npm test` and verified real denials of external and credential-pattern reads, workspace writes, and a loopback TCP connection. The no-add-on DTO acceptance also passed with Ollama 0.40.19 and `qwen3.5:9b`: `npm test` exited 0 with two passing tests, and `diff -ru` showed changes only to the DTO, both consumers and regression test. The original fixture template was not edited.
