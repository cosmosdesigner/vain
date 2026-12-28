# First-party add-ons

The three first-party add-ons ship as independent SDK v1 bundles alongside
`vain-git`. The build-time catalog imports only their manifests and packages
their entrypoints as data; guest code still runs in the isolated QuickJS
worker. Install and grant each add-on explicitly from `/addons`.

| Add-on | MVP behavior | Required broker access | Deliberate limit |
|---|---|---|---|
| `vain-search` | Rank literal workspace search hits with local sparse token/character-ngram vectors | Scoped workspace search | No model downloads, network, persistent index, or neural embeddings. Candidate recall starts with literal host-search matches |
| `vain-test` | Run the fixed Node built-in `node --test` command and return bounded output/exit status | Explicit `/usr/bin/env` process grant and a personal command-enabled profile | No arbitrary arguments, package installs or Jest/Vitest detection; tests are workspace code and may have side effects |
| `vain-docs` | Return a Markdown API draft from declarations and adjacent comments in one JS/TS file | Scoped workspace read | No AST/compiler, file writes, HTML output or publication; review draft before use |

## Shared constraints

- Each bundle contains only `manifest.json` and one classic JavaScript entry.
- Manifests use flat bounded schemas and declare only the Vain broker services
  they need. The host enforces workspace scopes and add-on grants.
- Bundles do not activate automatically. Updates require reviewing changed
  scopes and process grants.
- The host's existing file, search, process, payload and wall-time limits apply.
- No addon performs dependency installation, remote fetches, arbitrary shell
  execution, or writes generated documentation into a workspace.

## Follow-up options

1. If genuine neural semantic retrieval is required, add a narrowly scoped,
   host-owned local embedding service and select a compatible local embedding
   model. Splash's documented API currently exposes no `/v1/embeddings`
   endpoint; do not describe the sparse vector MVP as neural embeddings.
2. Expand `vain-test` only after defining explicit trusted runner profiles and
   timeout/output budgets for each supported framework.
3. Use a parser/AST dependency for `vain-docs` only if a self-contained
   dependency-free entry cannot meet accuracy requirements; keep output
   preview-only until a separately approved write workflow exists.

## Validation

`pnpm test` builds the product index and add-on catalog, validates all
first-party manifests/bundles, and runs isolated guest tests against the
real add-on entrypoints and bounded workspace broker.
