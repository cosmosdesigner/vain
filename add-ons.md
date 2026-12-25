# Installable add-ons

`/addons` opens the command palette for the bound profile. Inspect a bundle before installing it; enabled packages (including ones without grants) advertise their declared tools and commands. You can grant or revoke each declared read scope, disable a package without uninstalling it, or remove it and its grants. Updating shows any newly declared scopes and allows proceeding without granting them. A rollback is subject to the same review. Packages and grants are independent in `personal` and `work`.

The same lifecycle is available without a TTY:

```sh
node tests/fixtures/line-count/build.mjs /path/to/line-count-1.0.0.vain-addon
vain addons inspect /path/to/line-count-1.0.0.vain-addon --profile personal
vain addons install /path/to/line-count-1.0.0.vain-addon --digest SHA256 --grants deny
vain addons grant line-count notes
vain addons invoke line-count count_lines '{"path":"notes/file.txt"}'
vain addons revoke line-count notes
vain addons remove line-count
```

Replace `SHA256` with the inspected digest and run in a workspace bound to the profile (with a text file at `notes/file.txt` for the example). Use `vain --help` for the remaining commands. A selected archive is a local, explicitly chosen file, not a registry lookup. Compare the digest against a separately obtained trusted value where authenticity matters. The `--trusted` label is metadata, not permission to bypass the broker.

## Portable SDK 1

- A directory bundle contains `manifest.json` and one classic JavaScript file with a simple `.js` basename. A `.vain-addon` is an uncompressed UTF-8 JSON envelope `{ "format": 1, "sha256": "...", "files": { "manifest.json": "<raw text>", "entry.js": "<raw text>" } }`. Only those two entries are allowed. The digest hashes the UTF-8 bytes of `JSON.stringify([manifestText, entryName, sourceText])`. `entrySha256` in the manifest hashes the UTF-8 bytes of the source. Normalization or line-ending changes alter the digest.
- The portable manifest adds `entry`, `entrySha256`, and `contributions: { tools, commands }` to the SDK version-1 manifest. Each contribution has `name`, `description` and a flat object `inputSchema`: up to 16 string, integer or boolean properties, `additionalProperties: false`, optional `required`, and optional string length limits. There are no schema refs or regex. Tool names cannot shadow a built-in or another enabled add-on's tool. Commands are scoped to their package; only tools enter model requests.
- The entry assigns `globalThis.vainAddon = { invoke(name, input, host) { … } }`. It returns bounded JSON with a boolean `ok` field. `host.read(path)` is the only SDK 1 portable broker operation; it returns `{ content, totalLines, truncated }`. Read scopes are workspace-relative paths or subtrees (`.` for the entire workspace). The workspace's normal ignored-path, sensitive-path, symlink, hard-link, decoding, and read limits still apply. Git, web search, MCP, skills and review are not included.
- Vain stages and verifies the decoded bundle in memory without extracting files to archive-controlled paths or running install scripts. The profile's `addons-<profile>.lock.sqlite` stores the manifest, verified content, enabled state, grants and one previous version in the same SQLite transaction. SQLite recovers an interrupted commit; an update with an invalid manifest or digest never replaces the previous version. Source syntax and behaviour are checked at invocation, not during install; roll back if a validated bundle fails at runtime. Each model round rebuilds tool definitions from enabled packages. If the set changes while a request is being authorized or journaled, Vain blocks that request rather than sending an outdated preview. Existing session history is not rewritten.
- A new QuickJS/Wasm child runs each invocation and exits at the end. There is no module loader or Node guest API; the parent rechecks each broker request against the live package and grants. Guest limits: 8 MiB heap, 256 KiB stack, a 350 ms VM interrupt deadline, a 1.8 s host wall deadline, 32 KiB request/reply/result payload budgets and at most 12 broker calls. The archive, manifest and entry limits are 384, 24 and 256 KiB respectively. Runtime failures and cancellation do not change installed state.
