# Vain self-knowledge · SK-0

This is the historical SK-0 baseline, not the current runtime reference. Vain
answers product questions from the shipped bilingual [manual.json](manual.json);
the build derives the product index from the command dispatcher and tool
registry. For local models and verification, `/permit`, skills, MCP stdio and
turn budgets, see the [README](README.md) and the corresponding manual topics.
Offline answer coverage lives in [tests/knowledge.test.mjs](tests/knowledge.test.mjs).

Node 24.22.1, pnpm 12.29.0, CLI 0.3.0, SDK 1.0.0. Authentication, discovery,
streaming and lockfile changes predate SK. `pnpm test` initially failed in
doctor: macOS intentionally reports `keychain-not-probed`, not file presence.
`node tests/knowledge-budget.mjs`: scripted application request for “Explica esta
função”, 1 call, 2380 UTF-8 bytes JSON, ~794 tokens at 3 bytes/token (estimate).

| File · symbol | Source | Missing | Test |
|---|---|---|---|
| src/terminal/interface.tsx · command; conversation.ts · Conversation.pump | commands, pin | local answers | daily-interface |
| src/host/daily-application.ts · openDailyApplication | profile, events | session observations | knowledge |
| src/core/routing.ts · selectRoute | remaining, reason, rejected | safe rule | daily-interface |
| src/core/session-context.ts · buildContext | system, compaction | installed advice | sessions |
| src/core/coding-turn.ts · runCodingTurn | approval, stream, outcomes | safe summary | coding-loop |
| src/host/workspace.ts · Workspace.tools | definitions | availability | coding-loop |
| src/host/doctor.ts · localLoginStatus (import) | diagnostics | passive eligibility unknown | doctor |
| src/sdk/index.ts · RunEvent | journal | scoped query | sessions |
| scripts/pack-release.mjs · stage | package and SDK builds | manual | packed smoke |

## Reproduction and limits

1. `pnpm run typecheck`, `pnpm exec tsc -p packages/sdk/tsconfig.json`, `pnpm test`.
   The build generates `build/product-index.json` and checks package/manual
   versions, required topics, command references, uniqueness and slash help.
   The baseline doctor expectation now checks the macOS non-probing status.
2. `node tests/knowledge-budget.mjs`: same scripted task, one call, 2644
   bytes (~882 tokens), +264 bytes (~88 tokens). Normal coding still advertises
   four built-ins without add-ons. Mixed product requests add `vain_inspect`
   only for that turn. The largest measured single-topic supplement including
   its schema across the installed aliases was 970 bytes (~324 tokens) with
   synthetic state. Local answers have no provider request. The JSON byte
   heuristic is not a tokenizer; `contextCost` uses a different, conservative
   bytes-plus-framing estimate and subtracts the output reserve.
3. `node tests/knowledge-installed.mjs` requires Python 3, POSIX PTY and cached
   dependencies for `pnpm --offline`. It creates a private release directory,
   verifies the tarballs, installs CLI and SDK with scripts disabled, exercises
   an installed terminal with a contradictory README and removes the fixture.
   Missing and symlinked manuals are exercised in separate copies.
4. To reproduce interactively, launch `vain --profile work --state-dir DIR`
   in an empty directory with a fresh private DIR outside it. Ask “Quem és e
   como mudo de modelo?”, use `/pin KEY`, ask “E agora?” and “Porque escolheste
   o anterior?”. Without a work turn the previous decision is unavailable.
   Pinning does not prove a model served a request. Unopened add-ons are not
   started or enumerated; loaded tools remain subject to broker grants.

Offline runs: CLI and SDK compiled; 61 tests passed, one platform skip,
zero failures. Package installation and PTY passed. No project lint script.
Live Ollama, model cold load, subsequent inference latency and repeated
live Auto/pin comparisons were not authorized. No real-model claim.
