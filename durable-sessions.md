# Milestone 5 · Durable sessions

Use the existing host API with a trusted database path outside the workspace (private directory; existing database files must be mode `0600`) and the effective context and output reserve for each configured destination model. A new database is created with mode `0600`. Omitting `database` preserves the old, ephemeral application API.

```js
const app = await createCodingApplication({
  workspace, profile: { kind: "personal" }, provider, database,
  modelBudgets: { [model]: { contextTokens: 16384, reserveTokens: 2048 } },
});
const sessionId = await app.createSession();
await app.runTurn({ sessionId, model, instruction, approve });
app.close();
```

After restarting with the same workspace, profile and database:

```js
const [{ sessionId, turnId }] = await restarted.listResumable();
const outcome = await restarted.resumeTurn({ sessionId, approve });
const transcript = await restarted.store.readSession(sessionId, turnId);
```

- `listSessions()` includes completed and empty sessions; `readHistory(sessionId)` reads the full ordered transcript. For abridged output, call `readOutput(sessionId, event.data.outputRef.id)` to inspect the full **retained** payload. The workspace command tool still caps capture at 8 KiB per channel. IDs, approvals, and the original transcript survive compaction and migration.
- A pending approval pauses a durable turn when no decision is supplied. Resume can present it again. A previously resolved approval can only be reused for the same unstarted call and target, subject to current host policy. Starting another turn while one needs recovery is rejected.
- Resume reconciles an interrupted patch against its before and after hashes: applied, not applied, changed by another writer, or not safely inspectable. It never writes the patch again on recovery. A process killed during staging can leave a `.vain-patch-*` file ignored by workspace tools; a create that reached its final hard link is reconciled by removing its verified staging link. This is process-crash recovery, not a guarantee against filesystem or machine power loss.
- An interrupted command with committed intent and no result is **outcome unknown**: it may have completed or may still be running. `resumeTurn` returns `blocked/command_outcome_unknown` with the call and target before sending another model request. Inspect effects first. `recoverCommand: () => "skip"` records that unknown result and prevents the same command from running again in that turn; `"retry"` records a separate call which needs its own approval. Retry is an explicit choice, not an exactly-once guarantee.
- One local process writes a given workspace/profile/session at a time. SQLite transactions enclose only journal or lease updates, not model calls, approvals, or subprocesses. Writers are not timed out; a disproven PID can be reclaimed on restart. A PID reused by another live process fails closed until that PID exits. Use the store on a local disk, not a shared database across hosts.

Call `handoff({ sessionId, model, instruction, approve })` on an application configured with the destination provider, after the source turn has reached a terminal boundary. It retains the original turn and starts a fresh provider conversation from portable messages. Neither handoff nor output lookup crosses workspace/profile namespaces. Remote inference remains denied for work; a permitted personal HTTPS destination receives nothing until confirmation of that specific request. `approve` receives the portable `preview` and destination for remote requests.

The context builder reserves output capacity, then checks a conservative serialized-byte estimate plus framing headroom. It keeps whole call/result groups or folds them into a deterministic journaled checkpoint containing edit and verification facts. User instructions and completed assistant text (which may contain decisions) stay verbatim and attached to their own turns. When required data alone no longer fits, the application blocks with `context_budget`. Full original edits, failed output and omitted history remain inspectable locally. The estimate is not the provider's tokenizer; configure the **effective** server limit and account for its chat template and desired output.

Verification: `pnpm test` builds and runs `tests/sessions.test.mjs` as part of the full suite. The suite uses a disposable SQLite database and workspace, SIGKILLs subprocesses at controlled points, then lists and resumes the data through the public host application API. Provider handoff tests use scripted responses and intercepted transports; they do not require credentials or network access.
