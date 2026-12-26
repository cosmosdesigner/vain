# vain-git

Optional SDK 1.1 example, independent of the Vain application. Requires
macOS Command Line Tools and a normal repository rooted at the workspace.
No stage, commit, push, fetch or remote operations are exposed.

1. In this directory install the local SDK tarball with
   `pnpm add -D --offline --ignore-scripts /path/to/vain-sdk-1.1.0.tgz`.
   Run `node build.mjs /path/to/vain-git.vain-addon` and record the digest.
2. In your private Vain configuration, add this array under
   `profiles.personal.addonExecutables` and restart Vain:

   ```json
   [{"addon":"vain-git","executable":"/Library/Developer/CommandLineTools/usr/bin/git","metadata":".git"}]
   ```

3. Use `/addons` to inspect and install the archive. Check the digest, grant
   only the operations needed, and confirm the exact arguments each time.
   `/addon vain-git.status` accepts `{}`. Other commands are `diff`,
   `staged`, `log`, `branches`. Model tools are prefixed with `git_`.
   Commands and tools have independent grants. Reapprove grants on updates.

Only use trusted repositories. Output may contain private changes or historic
data. Model-invoked results become session history; review outbound previews.
Work, restricted or disabled command profiles cannot run these operations.
