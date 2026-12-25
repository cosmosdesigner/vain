# Vain · coding harness development plan

Vain takes its name from *vein*. Blood flows through veins, and tokens flow through Vain.

## Tech stack and alternatives

**Recommended combination:** TypeScript in strict mode, Node.js 26 LTS, React with Ink, SQLite through `node:sqlite`, and a Vain-owned agent loop. Use pnpm to manage the development workspace. Distribute one CLI command, `vain`. The user chooses where inference runs; choosing a local model never requires a second installation of Vain.

### Fast by default

The normal interaction is short. Run `vain` in a repository and type. The default screen contains the transcript, composer and one status line showing profile, active model and routing mode. Tool output opens on demand. A fresh install has four coding tools and zero optional integrations.

- **Launch path.** Start one on-demand CLI process. Render the composer before model discovery, login, repository search or loading any transcript beyond its visible tail. Accept typing immediately. If a first-use profile decision is needed, preserve the draft and resolve the decision before sending it.
- **Turn path.** Apply the local routing rules or the manual selection and call the chosen provider directly. Automatic routing adds zero inference calls. Pass cancellation through the stream and tool runner. Batch display updates while keeping input handling independent.
- **Idle cost.** Reuse the user's existing local model servers. Start the isolated extension runner on first active use and release it when idle. A clean install performs zero extension activations and zero outbound requests before the user chooses an operation that needs them.
- **Code footprint.** Ship one CLI application plus one public extension SDK. Core, providers, storage and terminal code are internal modules in the application. Keep their boundaries enforceable with import checks and contract tests. Each optional add-on owns its own dependencies.
- **Prompt footprint.** Build the tool list from active capabilities only. Disabled add-ons contribute zero schemas, instructions and tokens to a model request. Inspect a captured request in the empty-install test to verify this.

| Proposed acceptance target on the target Mac | Measurement |
|---|---|
| Fresh CLI process to editable prompt: p95 at or below 300 ms | Launch the packed release 30 times from a PTY with an existing config and warm filesystem cache. Time process spawn through the first echoed input. Report first-ever launch separately |
| Typing while output streams: p95 below 50 ms, zero lost characters | Replay a fixed transcript and subprocess output from disk through the real TUI. Type, scroll, resize and interrupt during replay |
| Zero model calls for routing and zero provider requests during ordinary startup | Run with instrumented transport adapters. Check both Auto and pinned modes, with the local servers stopped |

These are design targets. Baseline the installed release on the actual Mac. Record provider connection time, model load and time to first generated token separately so improvements to CLI startup can be measured independently of inference.

### Three coherent options

| Option | What you build with | Why choose it | What you take on |
|---|---|---|---|
| A · TypeScript terminal | Node.js, React, Ink, SQLite | Best fit for your React experience and a conversation-first interface. Core, UI and add-on SDK share a language. My recommendation | Vain owns the multiline editor experience, transcript windowing and render scheduling. Test those on long sessions |
| B · Native terminal renderer with React | TypeScript, Bun, OpenTUI React, SQLite | Attractive if keyboard selection, scroll boxes and rich diff navigation dominate daily use. OpenTUI offers these terminal primitives and a native renderer | Test the native renderer and release artifacts on each target. Switching runtime also requires rechecking database, credential and guest-runtime bindings |
| C · Native application | Rust, Tokio, Ratatui, SQLite via rusqlite | Attractive if independently installable native releases and close control of rendering are primary product requirements | A TypeScript add-on SDK still needs bindings to the host protocol. Maintaining those plus Rust ownership of input, OAuth and providers increases your development workload |

**Decision:** choose A for the implementation plan. Keep B as the renderer alternative if long-session behavior or editing ergonomics make Ink costly. With C, the strongest reason to change language would be a native distribution requirement. All three options leave inference performance largely to OpenAI, Ollama or llama-server. Renderer comparisons should measure typing and scrolling, separately from model latency.

### Recommended components

| Layer | Pick for Vain | Alternative and decision rule |
|---|---|---|
| Runtime and CLI | Node.js 26 LTS, strict TypeScript, ESM, `node:util.parseArgs` for startup flags | Bun if you choose option B and validate the native dependencies. Add a CLI framework only if commands grow beyond the existing parser |
| TUI | React + Ink. Keep live composer state local, separate immutable history from active output, and batch streamed display updates | OpenTUI React if its editor and scroll primitives materially improve the transcript replay test below |
| Agent loop and routing | Plain TypeScript state machine, discriminated event unions, async iterators and AbortController. Rules select from a measured model capability catalog | XState if pause/resume transitions become difficult to verify with a transition table. A model classifier can be a future routing plug-in if rules miss recurring cases |
| OpenAI login and inference | Documented Sign in with ChatGPT flow for eligible local projects, macOS Keychain for refresh credentials, official OpenAI TypeScript client inside the Responses adapter | Native fetch and SSE parsing if the client cannot express the plan-specific wire contract. Keep account login and token refresh in the provider boundary either way |
| Local inference | Native fetch against Ollama's chat API with NDJSON streaming, and llama-server's compatible chat-completions API with SSE. Both translate into Vain model events | Ollama JS client or a compatible OpenAI client inside the corresponding adapter if it measurably simplifies cancellation and complete tool-call handling |
| Session persistence | SQLite via the built-in Node driver, short transactions and versioned SQL migrations. Keep large logs outside the input/render path | better-sqlite3 if the pinned Node driver lacks a required operation. JSONL works well for exporting transcripts; transactional resume is the reason to choose SQLite as primary storage |
| Extension API | Versioned JSON Schema and Ajv validation at the host boundary. Publish TypeScript author types. Use the same serialized requests across trust levels | Zod with exported JSON Schema if authoring in TypeScript becomes the priority. Confirm round trips preserve the wire contract |
| Extension isolation | QuickJS/Wasm via quickjs-emscripten in a child process. Load it when an add-on runs. Expose a narrow set of brokered calls | Wasmtime with an explicit host ABI if add-on authors need several implementation languages. A plain Node worker alone does not enforce the restricted trust model |
| Workspace operations | Node filesystem APIs for bounded reads and guarded writes, ripgrep for repository search, child_process.spawn for commands. Evaluate sandbox-runtime inside the host adapter for restricted work-profile execution | Use an external container runner when a work profile requires that isolation and can support its filesystem and startup costs. The command runner and the add-on sandbox have separate responsibilities |
| Configuration and credentials | Schema-validated JSON for profiles and manifests, a lockfile for installed add-ons, an OS credential adapter for tokens | TOML for hand-edited profiles if that becomes a usability issue. Add another OS key store when targeting another OS |
| Build, tests and release | pnpm workspaces, tsc, Vitest, ink-testing-library for components, and a PTY replay suite for actual terminal behavior. Build the JS CLI with an npm bin entry and test the packed tarball on a clean Mac | Node's test runner if fewer dev dependencies matters more than Vitest's workflow. Consider a standalone executable once installation without Node is a real requirement |

Versions above set the runtime family. Pin compatible library releases together when implementation starts. Keep React, provider SDK types and database handles out of the add-on contract. Git, MCP and web search stay independently installable.

**Technology references.** [Node release lines](https://nodejs.org/en/about/previous-releases) · [Ink](https://github.com/vadimdemedes/ink) · [OpenTUI](https://github.com/anomalyco/opentui) · [Ratatui](https://ratatui.rs/) · [Node SQLite](https://nodejs.org/api/sqlite.html) · [Ajv](https://ajv.js.org/guide/typescript.html) · [restricted command runtime candidate](https://github.com/anthropics/sandbox-runtime)

## Product contract

Build a TypeScript/Node.js application with its own agent loop and public extension SDK. The product surface is a keyboard-first terminal UI. It connects to OpenAI through ChatGPT plan login, to Ollama through its local daemon, and to llama.cpp through llama-server. Manual selection and automatic routing are both first-class. Personal and work repositories get independent profiles. A fresh install has zero optional add-ons.

**Core budget.** Ship the terminal, loop, session store, router, three adapters, extension host and four workspace tools: read, search/list, patch/create and run. The empty-extension configuration must take a coding task from investigation to a tested change. Git integration, web search, MCP, repository instruction discovery, skills and code review are future installable packages. A diff comes from the before/after edit record and works outside Git. Repository tests can be run with the built-in command tool.

**Design defaults to confirm.** Target the Mac first, use Ink for the TUI and SQLite for sessions. Start work repos with cloud use disabled and ask before personal sessions escalate from local to cloud. Prompt before unconfigured commands. These defaults are proposals; an account login alone never grants a repository permission to send code. Treat the example below as a proposed acceptance case.

**Example acceptance task.** Open a dirty TypeScript repository. Ask where a DTO field is consumed. Ask for a change and its regression test. Inspect the diff, interrupt the test process, exit, resume, and rerun the test. The answer identifies the edits made by the agent, the exact test outcome, and any earlier user edits that overlap. Repeat on each approved backend.

## Architecture and dependency direction

Start with one application and one composition root that assembles its modules. A public extension SDK can live in the same repository. Folders and import rules are enough to enforce code structure. A service split or public package release needs a concrete consumer.

| Module | Responsibility | Boundary |
|---|---|---|
| Host | Open a workspace, read trusted configuration, load enabled extensions, construct the app, shut it down | The only module that knows which concrete implementations are installed |
| Core | Own the turn state machine, transcript, cancellation, tool dispatch and context budget | Imports contracts. Run it in tests with an in-memory store and scripted model |
| Extension SDK | Define the public types, registration lifecycle and capabilities handed to an add-on | Version this surface. Keep provider SDKs, database handles and UI components private |
| Provider adapters | Discover available models, stream model output, assemble tool calls, classify errors, report capabilities and usage | All provider-specific payloads stop at this boundary |
| Workspace tools | Read, search, patch and execute commands through host-supplied workspace and process interfaces | Identify workspace roots explicitly. Report the working directory and exit status |
| Session store | Persist ordered events, active run state and references to large tool output | Credentials live outside the transcript. Schema versions and migrations belong here |
| Client | Render events, collect input, show edits, cancel, resume and respond to permission requests | Calls the same application commands that an automated client could use |

### What “all add-ons talk to an abstract layer” means in practice

An add-on implements a manifest and an activation function. The host gives it a narrow interface containing only its declared contributions and granted capabilities. A Git add-on registers a tool and receives a workspace-scoped Git or process capability. It never imports the terminal client, calls another add-on by path, opens the session database or reaches through the host to a provider. The same rule applies to add-ons shipped with the harness.

| Contract | Minimum surface | Example acceptance check |
|---|---|---|
| ModelProvider | discover, describe capabilities, stream a request with cancellation | A scripted provider replaces a live one without changing the loop |
| Tool | Name, description, input schema, side-effect category, execute with scoped services and cancellation | Invalid arguments produce a tool error before execution |
| ExtensionHost | Register tools, commands or supported hooks. Dispose registrations when the session ends | Disabled add-ons disappear from commands and the prompt |
| RunEvents | Ordered, typed notifications with session, turn and call identifiers | A second client can render the same run without scraping text |
| SessionStore | Append a batch atomically, read by ID, list resumable sessions, migrate | Killing the process during a write leaves a readable session |
| Policy | Decide use of tools, workspace paths, subprocesses and providers against the effective profile | A repository instruction cannot grant itself access to another workspace |

Hooks need an explicit ordering rule. Use events for observation and named requests for decisions that can change execution. Reject duplicate tool names on registration. An add-on failure identifies the add-on and affected capability. Required capability failures stop the dependent action. Optional observers can fail without losing the run. Extensions should receive only the input they need, including when observing an event.

Use one portable add-on format and one host protocol for both trust levels. Run add-on bundles as JavaScript in a QuickJS/Wasm runtime in a separate worker process, with no ambient Node APIs, module loader, environment, filesystem or network bindings. TypeScript authors compile to the same portable JS bundle. The worker sends typed requests to the host. A trusted author can receive remembered grants; a third-party package starts with its declared grants reviewed at install. Both take the same route through policy. Apply runtime memory, stack, CPU and wall-clock limits and bound broker requests and payloads. Validate this design on the target Mac before committing to the runtime. Never pass a Node object or credentials into the guest.

## The agent loop

1. Capture the user's instruction, workspace, profile, selected model and any instructions supplied by an enabled add-on. Record a turn ID.
2. Build the context from the current goal, relevant files, active tool definitions, recent conversation and any durable summary. Reserve space for results and output using the active model's limits.
3. Stream a model turn. Normalize text and tool-call events. Keep partial arguments buffered until a complete call arrives. Reasoning or provider continuation data, where required, stays scoped to that adapter.
4. Validate the tool name, arguments, workspace scope and permissions. If a decision is needed, persist the pending request and show the actual command, path or destination.
5. Record the intended effect, run the tool, persist its result, then return that result to the model. Start with sequential writes. Parallelize read-only calls only when the adapter and tool declarations support it.
6. Stop on a final answer, cancellation, exhausted configured budget or unrecoverable error. A repeated identical failure becomes a visible blocked run. Report commands attempted, their outcomes and remaining work.

Kill the process between tool completion and result persistence during testing. For a file patch, compare expected and resulting hashes to reconcile the outcome. For a command with uncertain external effects, surface the ambiguity before another attempt. Reconnecting a provider stream must never silently run the command again.

### Files, commands and context

- **Read/search.** Return file paths and line ranges. Handle ignored paths, binary content, large files and truncated results explicitly. Re-read a bounded excerpt on demand.
- **Edit.** Use a patch or exact replacement with an expected preimage. Reject stale or ambiguous edits. Preserve encoding and line endings where supported. Show the post-edit diff and preserve unrelated user changes.
- **Execute.** Carry an explicit working directory, cancellation signal and output budget. Stream stdout and stderr, record exit status, clean up the process tree, and keep enough local output to inspect a truncated failure. Restrict command capabilities according to profile.
- **Context.** Pin the current task, explicit workspace constraints, decisions, changed paths and unresolved test failures. Keep a tool call paired with its result. On compaction, journal the summary and which events it covers. Reopen files before making a stale edit. Model switches recompute the budget using the destination model.
- **Persistence.** A proposed single-user implementation is SQLite with transactions and one active writer per session. Keep message content, call records, approvals and backend cursors associated with stable IDs. Retain the original session across upgrades and test migrations on copies. A second terminal should see an active writer or open its own session.
- **Switching providers.** Start a fresh backend conversation from portable messages and a handoff containing the task, edits and tests. Preserve the original session branch and tool outcomes. Before a local-to-cloud transfer, apply the selected workspace policy to every piece of outbound context.

## Provider engineering

| Adapter | Build | Prove before relying on it |
|---|---|---|
| Ollama | Connect to the configured existing daemon. Discover installed models, use native chat streaming, normalize full tool calls and report actual configured context when available | Installed model reads a fixture file via a tool, consumes its output, makes a scoped edit and stops. A missing model or stopped daemon produces an actionable local error |
| llama.cpp | Connect to the configured llama-server endpoint. Discover the served model, use its supported streaming protocol and respect its actual context setting and chat template | Repeat the same task on a known tool-capable model/template. Detect malformed calls, server restart and context overflow. Keep the affected model available for chat if appropriate |
| OpenAI sign-in | For an eligible personal project running locally, the documented direct integration can power the harness's own loop. Register the installation under its own name, perform browser authorization, persist the issued client registration per account/workspace, verify the granted plan permission, discover eligible models, and stream Responses | Test sign-in, denied plan permission, a real tool round trip, restart, refresh, quota exhaustion, account revocation and logout. Make model eligibility visible. The account connection and the ability to run inference are separate checks |

Keep the model ID, runtime, endpoint, template or relevant config fingerprint, effective context and observed tool support together. An OpenAI-compatible endpoint is a transport clue, not proof of reliable editing. Offer a small repeatable tool-call diagnostic and record its result. Register providers lazily so either local backend can operate with the network offline and without OpenAI credentials. In a local-only profile reject remote endpoints and prevent implicit cloud model selection.

For the direct OpenAI adapter, persist a stable installation ID. Use the documented loopback browser flow, PKCE, state and nonce. Keep tokens in the OS credential store, separate from repo settings and extensions. Run one refresh at a time per account. Use the account-specific model list. Current HTTP plan requests require streaming, disabled server-side storage, and explicit history. Encode functions using the supported tool grouping. Handle an incomplete stream distinctly from a completed answer. Check tool invocation with the actual selected account and model before declaring the adapter ready.

## Development sequence

Treat these as integration dependencies inside one release plan. Each stage leaves a testable piece of the final harness.

| Stage | Work items | Exit evidence |
|---|---|---|
| [1 · Define replacement](#prompt-1) | Record the chosen Mac terminal workflow, profile decisions and acceptance tasks. Capture representative tasks and current OpenChamber outcomes on disposable repo snapshots | A short acceptance matrix lists the chosen tasks, allowed actions, expected changes and how to verify each one |
| [2 · Retire provider risk](#prompt-2) | Exercise streaming and one complete read-tool-result round trip through both local runtimes and the direct ChatGPT sign-in path. Capture sanitized fixtures, record builds and supported features | Real account and real local models can complete the round trip. Unsupported features are recorded per model. Identify account or model restrictions before building UI around them |
| [3 · Own the contracts](#prompt-3) | Write minimal SDK interfaces, add versioned manifests and a composition root. Implement a scripted model, tool registry and a sample add-on outside the core | An independently authored tool can be enabled or removed without a core edit. A contract test rejects invalid calls and incompatible SDK versions |
| [4 · Build the coding loop](#prompt-4) | Implement streaming, turn state, scoped file/search/edit/process tools, approvals, cancellation and completion reporting | Scripted and live runs solve the DTO acceptance task. Test stale files, partial streams, failed commands and overlapping user edits |
| [5 · Make sessions durable](#prompt-5) | Add durable history, output references, compaction, resume, provider handoff and crash reconciliation | Interrupt before a tool call, during a write and after a command. Resume each run without losing user edits or repeating side effects |
| [6 · Build the daily interface](#prompt-6) | Implement the terminal client, manual and automatic model selection, live tool output, diff inspection, cancellation, session picker and config diagnostics. Keep infrequent settings in config | Complete a normal coding session without touching internal storage or restarting to learn what went wrong |
| [7 · Make add-ons installable](#prompt-7) | Build install, inspect, enable, disable, update, rollback and remove. Use an external fixture package to exercise each contribution point; run it with trusted and restricted grants | The same release passes with an empty extension directory and with the fixture installed. Install, revoke and uninstall work without editing or rebuilding the harness |
| [8 · Package and cut over](#prompt-8) | Add repeatable installation, doctor diagnostics, upgrade and rollback procedures, config/schema compatibility tests and a local-only smoke test | Install on a clean profile, resume an older session, pass the agreed workload and adopt as the default after comparing results |

## OpenCode milestone prompts

Place this plan in the Vain repository as `coding-harness-development-plan.md`. Start OpenCode in that repository and paste **one block at a time, in order**. Each block also works in a fresh conversation. The repository and this plan carry the context between runs. If a live check needs your login, model server or Mac, the milestone report gives you the command to finish it there.

<a id="prompt-1"></a>

### 1 · Define replacement

```text
Implement milestone 1 of Vain: Define replacement. Read coding-harness-development-plan.md and the repository instructions. Inspect existing work, preserve unrelated changes and reuse completed pieces.

Establish the acceptance baseline for replacing OpenChamber. Use the Mac-first TypeScript/Node design in the plan. Create a small disposable TypeScript fixture with a DTO, two consumers, a test command and a reproducible pre-existing user edit. Include a reset mechanism scoped to a temporary copy. Make the starting tests pass and demonstrate that resetting the fixture preserves the source template.

Write a compact acceptance matrix for finding callers, adding a field across the consumers, repairing a failing test, and interrupting then resuming work. For each, specify the user prompt, starting state, allowed effects, expected diff or answer, and exact verification command. Cover personal and local-only work profiles. Use representative synthetic code for work scenarios.

Run the fixture checks. Where OpenChamber is available, capture its actual time to verified completion, corrections and unintended changes against the same snapshot. Where it is unavailable, leave the measurements pending with a reproducible procedure. Deliver the fixture and matrix. Leave product implementation for milestone 2.

Stop after this milestone. Report changed files, commands actually run, pass/fail results, and any pending checks with their exact prerequisites.
```

<a id="prompt-2"></a>

### 2 · Retire provider risk

```text
Implement milestone 2 of Vain: Retire provider risk. Read coding-harness-development-plan.md and the repository instructions. Inspect existing work, preserve unrelated changes and reuse completed pieces.

Build the three real provider adapters far enough to complete the same read-tool round trip against the milestone 1 fixture. Set up the lean pnpm workspace, strict TypeScript and Node ESM if needed. Keep provider code reusable by the later core. Use a minimal internal request/event type and a diagnostic entry point.

Implement Ollama native streaming, llama-server compatible streaming, and OpenAI Responses through the documented Sign in with ChatGPT flow for eligible local projects. Consult the plan’s official references for current auth and tool payloads. Implement browser consent, host/client identity, secure credential storage, refresh and logout. Respect profile permissions before sending data. Discover models only on demand. Use configured model IDs or discovery results.

For each backend, have the model request a fixture read, execute that read, return its content and verify the final answer against a value only in the file. Exercise fragmented calls, cancellation, truncated streams and unavailable models with deterministic fixtures. Run live checks on configured backends. Record runtime/model/template, the actual outcome and a rerun command separately for each. If a browser login or local daemon is unavailable, finish the other adapters and fixture tests; identify exactly which live check remains. Keep secrets and account identifiers out of logs.

Stop after this milestone. Report changed files, commands actually run, pass/fail results, and any pending checks with their exact prerequisites.
```

<a id="prompt-3"></a>

### 3 · Own the contracts

```text
Implement milestone 3 of Vain: Own the contracts. Read coding-harness-development-plan.md and the repository instructions. Inspect existing work, preserve unrelated changes and reuse completed pieces.

Turn the provider and tool shapes exercised in milestone 2 into Vain’s core contracts and public add-on SDK. Keep one CLI application and one public SDK package. Define the model stream, tool registry, ordered run events, session-store port, policy decision and extension host. Add versioned manifest and message schemas with runtime validation. Keep provider SDKs, database handles and React types behind their adapters.

Wire the three existing providers through the composition root. Add a scripted provider and an in-memory store for deterministic runs. Create a separately built fixture extension that registers a line-count command and requests a workspace file read through the host. For this milestone use a test host with explicit fixture registration; implement distributable installation and untrusted execution in milestone 7.

Test activation, invocation, cancellation, disposal, invalid arguments, duplicate names, unsupported SDK versions and a denied capability. Disable the fixture and verify its tool definition disappears from the next model request. Demonstrate that adding the fixture requires zero changes to core code. Re-run the provider contract checks.

Stop after this milestone. Report changed files, commands actually run, pass/fail results, and any pending checks with their exact prerequisites.
```

<a id="prompt-4"></a>

### 4 · Build the coding loop

```text
Implement milestone 4 of Vain: Build the coding loop. Read coding-harness-development-plan.md and the repository instructions. Inspect existing work, preserve unrelated changes and reuse completed pieces.

Implement the coding turn end to end using the existing provider, store and policy contracts. Drive the state machine from a testable application entry point that the later TUI can call. Stream model output, assemble complete tool calls, validate inputs, obtain required approvals, execute, return results, and finish or cancel with a truthful status. Stop repeated failures and enforce a configurable turn budget.

Register exactly four built-in workspace tools: read, search/list, patch/create and run. Scope paths to the workspace, preserve unrelated edits, reject stale patches, bound outputs, and record command location and exit status. Interrupt the running process tree. Enforce personal/work policy in the host, including restricted command execution on supported systems. Use the current store interface to record intended and completed effects.

Run the milestone 1 DTO change with the scripted provider and an available live tool-capable model. Verify the resulting diff and tests, stale-file handling, denied actions, malformed and partial tool calls, nonzero exits and cancellation. Confirm that an empty add-on configuration solves the task. Durable restart handling belongs to milestone 5.

Stop after this milestone. Report changed files, commands actually run, pass/fail results, and any pending checks with their exact prerequisites.
```

<a id="prompt-5"></a>

### 5 · Make sessions durable

```text
Implement milestone 5 of Vain: Make sessions durable. Read coding-harness-development-plan.md and the repository instructions. Inspect existing work, preserve unrelated changes and reuse completed pieces.

Implement the SQLite session store behind the existing port using node:sqlite, versioned migrations, stable IDs and short transactions. Support session listing, single-writer coordination, large output references, durable approval state and resume. Persist intent before side effects. Reconcile a patch with its before/after hashes. For a command whose outcome is unknown after a crash, expose that state for a decision before another execution.

Implement bounded context construction, durable compaction and portable handoff between providers. Preserve task constraints, call/result pairing, edits and failed checks. Check the destination profile and model budget before transferring any context. Keep personal and work sessions separate.

Use disposable data and inject interruptions before a call, during a write, and after a command succeeds but before its result is journaled. Restart the application and verify preserved user edits, readable history and no duplicate command effects. Also test concurrent writers, migration of an older store fixture, compaction near a model limit, and a denied local-to-cloud handoff. Show one recovered session through the normal application API.

Stop after this milestone. Report changed files, commands actually run, pass/fail results, and any pending checks with their exact prerequisites.
```

<a id="prompt-6"></a>

### 6 · Build the daily interface

```text
Implement milestone 6 of Vain: Build the daily interface. Read coding-harness-development-plan.md and the repository instructions. Inspect existing work, preserve unrelated changes and reuse completed pieces.

Ship the working vain terminal command using React + Ink. Connect the real loop, providers, policies and durable store. Open into a transcript, multiline composer and compact status line. Keep typing responsive while a model streams or tests run. Implement expandable tool output/diffs, approvals, cancellation, queued follow-ups, session resume and model selection. Use the plan’s Claude Code interaction reference and Vain’s own visual design.

Implement both manual pinning and deterministic automatic routing. Filter by profile, availability, context and tested capabilities. Explain the selected route. Keep a tool call paired with its result on one backend. Apply the profile’s cloud handoff decision before sending context. Defer provider discovery and add-on startup until needed.

Run a PTY replay with Portuguese accented input, a long session, noisy output, resize and interrupt. Verify draft, cursor, scroll position and completed edits survive. Instrument cold versus warm launch, routing inference calls and startup network requests. On the target Mac, use 30 warm-cache launches for the 300 ms p95 startup target; measure p95 key echo against 50 ms and count lost characters. Record hardware, sample sizes and observed results. Keep Mac measurements pending if testing elsewhere. Run the DTO task through the TUI and exercise both routing modes.

Stop after this milestone. Report changed files, commands actually run, pass/fail results, and any pending checks with their exact prerequisites.
```

<a id="prompt-7"></a>

### 7 · Make add-ons installable

```text
Implement milestone 7 of Vain: Make add-ons installable. Read coding-harness-development-plan.md and the repository instructions. Inspect existing work, preserve unrelated changes and reuse completed pieces.

Implement package lifecycle on top of the existing SDK and host: inspect, install from a local bundle or selected versioned archive, enable, disable, update, roll back and remove. Expose lifecycle and grant controls in the TUI command palette. Validate manifest, SDK version, archive containment, size and digest before atomic activation. Record the lockfile and recover from interrupted updates. Ask for new grants when an update broadens access.

Execute portable JS bundles in a lazily started QuickJS/Wasm child process. Trusted and third-party packages both use the same validated broker protocol. Enforce time, memory, payload and capability limits. Scope remembered grants to the profile. A fresh install has zero optional packages, zero runner starts and zero add-on prompt tokens.

Build the external line-count fixture as an archive. Install it through the real entry point, grant read, invoke it, revoke the grant and verify denial. Test an update requesting additional access, a failed update, rollback, SDK mismatch, worker timeout, disable and uninstall. Compare actual outgoing tool definitions before and after removal. Keep Git, web search, MCP, skills and review as future packages; the fixture proves the installation path.

Stop after this milestone. Report changed files, commands actually run, pass/fail results, and any pending checks with their exact prerequisites.
```

<a id="prompt-8"></a>

### 8 · Package and cut over

```text
Implement milestone 8 of Vain: Package and cut over. Read coding-harness-development-plan.md and the repository instructions. Inspect existing work, preserve unrelated changes and reuse completed pieces.

Produce the distributable vain CLI and compatible SDK artifact from a clean build. Install the packed artifacts into a clean temporary profile and use the installed command for acceptance. Add concise install, upgrade, backup, restore and rollback instructions plus a doctor command for runtime, local endpoints, model capabilities, login status and restricted command support. Keep diagnostic output credential-free.

Run the acceptance matrix on disposable snapshots. Exercise manual and auto routing, personal and local-only work profiles, the three providers where configured, offline local editing, cancellation/resume, the empty add-on state and the installed fixture. Upgrade from an earlier artifact or explicitly identified compatibility fixture, resume an older session and demonstrate rollback against a backup. Re-run the packed CLI performance tests on the target Mac and compare with the milestone 1 OpenChamber baseline using matched tasks and models where possible.

Report a cutover decision per profile, listing verified outcomes, regressions, missing live checks and the exact recovery command. Use real measurements for latency, corrections and unintended diffs. Fix reproducible release defects and rerun affected checks. Deliver the local release and instructions; leave registry publishing and changes to the user’s default launcher as explicit user actions.

Stop after this milestone. Report changed files, commands actually run, pass/fail results, and any pending checks with their exact prerequisites.
```

## Manual and automatic routing

Manual mode pins a provider and model until the user changes it. If that model cannot perform a requested operation, show the limitation and a switch action. Auto mode begins with a rules file and a local capability catalog. It works offline and needs no additional model call to classify ordinary requests.

1. Filter candidates by profile permission, availability, effective context and capabilities required for the task. Perform this check before the provider sees the prompt. Recheck on follow-up turns and handoffs.
2. Use explicit task signals and recent session state. A read-only investigation can use a fast local tool-capable model. A bounded edit can use a local model that passed the editing eval. A broad redesign or a task beyond local context can use an eligible cloud model if the profile permits. When ambiguous, keep the current eligible model or show the choice.
3. Pick among qualified candidates using outcomes from the repository benchmark, including first-pass correctness, elapsed time and interventions. The selector records a short reason. Keep the same backend across a tool call and its result.
4. Escalate at a turn boundary on concrete evidence such as repeat-invalid tool arguments, a context limit or repeated failed verification. Build the handoff from the task, selected excerpts, edits and test results. Show what would leave the machine. Keep working offline or pause if the profile disallows transfer.
5. The footer shows the selected model and mode. A manual override wins until the user returns to Auto. Log the route decision locally so a poor choice can become an eval case.

**Example.** “Find every caller of this DTO” stays local when the model passed the read/search diagnostic. “Add this field using the same pattern and run the existing tests” selects a model that passed the edit diagnostic. If verification keeps failing, the UI offers a handoff with the changed files and error excerpt. Under a local-only work profile, the eligible choices remain local.

## Terminal interaction

**Interaction reference: Claude Code.** Use its conversational rhythm as the design reference. Vain gets its own layout, typography treatment, command names and status indicators. The default screen opens directly into the repository conversation. Type a multiline request, watch concise tool activity, expand the interesting result and return to the same draft. Slash commands expose available actions; a model picker makes switching between Auto, OpenAI and local models explicit. [Claude Code interactive mode](https://code.claude.com/docs/en/interactive-mode)

**A renderer acceptance test worth running on your Mac:** replay a long saved session, stream a noisy test command, type and edit a Portuguese follow-up with accented characters, expand the failed assertion, resize the terminal, then interrupt the command. The draft, cursor, scroll position and completed tool results must survive. Measure keystroke-to-echo latency and count lost characters; a proposed target is p95 below 50 ms and zero lost input during the replay. Use the same recording for OpenTUI if Ink misses this target after render batching and history windowing. This is a proposed threshold, not a measured result.

Use one transcript, a multiline composer and a compact footer. Header information is limited to repository and profile. The footer shows Auto or pinned model, provider, run state and context remaining when known. A collapsed tool row shows the action, target, result and elapsed time. Expand it to see the command, output or before/after diff. Keep the active run visible while typing a follow-up; send queued instructions at a defined turn boundary.

| Interaction | Proposed behavior |
|---|---|
| Start in a directory | Open the composer immediately. Restore the last profile binding and offer resume. Defer provider discovery until needed |
| Model picker | One key or slash command opens Auto plus available models grouped by runtime. Show offline, limited or login-required status with a reason |
| Approval | Show the concrete operation, working directory, destination and scope. Offer allow once, deny and, where policy permits, remember for this profile |
| Cancel | Escape dismisses an overlay first, otherwise interrupts the active turn. Preserve partial output and identify completed edits. Restore the terminal on exit |
| Sessions and changes | Search recent sessions for the current workspace. Open a file diff without leaving the transcript. A narrow terminal switches to stacked views |
| Extensions | The command palette exposes installed packages, requested capabilities, grants and enable state. Empty installs show no extension controls in the main view |

Implement against a replayable event stream. Test selection, paste, Unicode width, resize, keyboard focus, non-color status indicators, large streamed output and terminal restoration after a crash. Measure input responsiveness during a noisy test run on the target Mac. Keep the input path independent of provider latency.

## Extension installation and SDK design

Install from a local bundle or an explicitly selected versioned archive. Record ID, version, compatible SDK range, content digest, entry point and declared contributions in a lockfile. Inspect and validate the manifest before activation. Unpack into a staging directory with containment and size checks, verify the digest, then atomically activate. Installation runs no package lifecycle scripts. An update that broadens capabilities asks for a new grant. Preserve the previous working version for rollback. A repository may suggest a package; only a user action activates it.

| Future add-on | Uses the SDK to | Core commitment today |
|---|---|---|
| Git | Register status/diff/commit commands and request individually scoped operations | Define tool/command registration and a broker for approved host operations |
| Web search | Register a search tool and call an approved network origin | Define bounded network requests and host-owned credentials scoped to a destination |
| MCP | Translate server tools to SDK tool definitions and forward results | Define tool lifecycles and a brokered transport. When developed, an external server process needs its own permissions |
| Skills or AGENTS.md | Supply named instructions or a bounded context contribution for matching workspace paths | Define source attribution, priority and a context budget |
| Review | Register a command that obtains diff context and requests inference using the session profile | Define a host-mediated inference request subject to the same router and outbound policy |

Implement contribution contracts when a fixture exercises them. A public protocol should specify error codes, cancellation, timeouts, version negotiation and additive compatibility. Typed requests over the SDK cover normal development; validation also happens at runtime. Tool results and UI contributions are bounded structured data. The host renders them. A command contribution can display a list, prompt or diff without mounting arbitrary React components inside the terminal.

**Example contract test.** A separately built package registers a line-count command and requests read access to a selected file. Install its archive, grant read, invoke it in the TUI, then revoke access and rerun. The second invocation must return a permission error. Updating the package to request network access preserves its existing read grant and requires a separate decision for network access. Removing it also removes the command and its prompt footprint.

## Personal and work profiles

Bind a profile explicitly on first use of a repository and show the binding in the terminal. Store profile policy outside the repository. Workspace overrides can narrow access. Personal and work profiles have independent enabled packages, credential references, session namespaces, router preferences and allowed destinations. A local work profile must make no automatic cloud discovery, telemetry or model calls. Allow a work-approved account only if explicitly configured.

Separate routing permission from command execution permission. Repository scripts can read files or use the network even when their command name looks routine. Command display, an allowlist or a working directory alone cannot enforce a restrictive profile. Choose a tested process isolation backend for restricted runs and check its actual file/network enforcement on the target OS. If unavailable, keep restricted command execution disabled and explain which requirement is missing. Personal profiles may explicitly allow ordinary local shell execution. Apply destination policy across providers, extension networking and subprocesses. Never pass the OpenAI credential store into a command environment.

## Suggested repository structure

| Location | Ownership |
|---|---|
| app/src/terminal | CLI entry, Ink components and keyboard handling |
| app/src/core | Turn state, router, session orchestration, context builder, tool dispatcher |
| packages/sdk | Add-on author API, manifest schemas, public events and protocol version |
| app/src/host | Composition root, configuration, policy, SQLite, credential storage, command execution and extension broker |
| app/src/providers | Separate openai-login, ollama and llama-cpp modules; each owns its wire format |
| app/src/extension-runner | Isolated guest runtime, execution limits and SDK message transport |
| tests/fixtures and tests/evals | Standalone test add-on, scripted transcripts and disposable coding repositories |

Use one pnpm workspace containing the CLI application and the public SDK. Release the internal modules together with the CLI. Only the extension SDK and package format need an external compatibility promise. CI should reject imports from add-ons to core, host, client or provider implementations.

## Release and replacement criteria

- **Correctness.** Repeat read-only investigation, bounded edit, failing-test repair and cross-file change on pinned repo snapshots. Record actual test outcomes, unintended diffs and user interventions. Run representative cases through each runtime with a model suited to that case.
- **Reliability.** Test cancellation, concurrent sessions, shutdown during a write, stale edits, stream truncation, login expiry and one unavailable backend. A model failure leaves the transcript and workspace inspectable. Local-only editing works with the internet disconnected.
- **Extension boundary.** Run the same external fixture on both trust profiles. Check grant revocation, attempts outside the granted workspace, time and memory bounds, malformed results, incompatible versions and disabled packages. Also test a fresh install with zero optional packages.
- **Daily usability.** Compare against OpenChamber on the same snapshots and, where possible, the same models. Collect time to first useful action, time to verified completion, manual corrections and routing mistakes. Choose acceptable latency on the actual Mac after measuring cold and warm runs.
- **Install and recovery.** Produce a pinned distributable CLI, clean install instructions, a doctor command and an upgrade from the previous release. Back up the session store before migrations and verify restore plus downgrade on a fixture. Change the default launcher only after the personal and work profiles pass their representative tasks.

**Implementation starting point.** Commit a tiny fixture repo and the normalized tool-call transcript first. Make each provider complete the same file lookup and consume its result through the real wire protocol. In parallel in the project schedule, design the terminal around recorded events. Those two pieces meet at the core contract. Their behavior provides a firmer base for the SDK than designing every future integration upfront.

## Primary references

- [OpenAI integration guide for local projects](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt) · [sign-in and host registration](https://developers.openai.com/siwc/token-sharing-open-source) · [current transport and tool limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)
- [Ollama tool calling](https://docs.ollama.com/capabilities/tool-calling) · [llama.cpp function calling and chat templates](https://github.com/ggml-org/llama.cpp/blob/master/docs/function-calling.md)
- [Pi extension model](https://docs.pi.dev/latest/extensions) · [Ink terminal rendering](https://github.com/vadimdemedes/ink) · [QuickJS/Wasm runtime and resource controls](https://github.com/justjake/quickjs-emscripten)
