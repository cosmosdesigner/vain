# vain-git

Optional SDK 1.1 example, independent of the Vain application. Requires
macOS Command Line Tools and a normal repository rooted at the workspace.
No stage, commit, push, fetch or remote operations are exposed.

1. In Vain open `/addons` → **Browse bundled add-ons · offline** → **Git**.
   Review the manifest and grants before confirming. No SDK or build step
   is needed on the user's machine.
2. Select **Apply and enable local read-only queries** in `personal` or `work`.
   For an existing installation, use **Enable all local read-only queries**
   in `/addons` or manage grants individually.
3. Ask about your branches or use a command.
   `/addon vain-git.status` accepts `{}`. Other commands are `diff`,
   `staged`, `log`, `branches`. Model tools are prefixed with `git_`.
   Commands and tools have independent grants. Reapprove grants on updates.

Only use trusted repositories. Output may contain private changes or historic
data. Model-invoked results become session history; review outbound previews.
Disabled commands and explicit policy restrictions still apply.
