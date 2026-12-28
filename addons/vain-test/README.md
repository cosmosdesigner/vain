# vain-test

Runs the Node.js built-in test discovery command `node --test`. The scope is
deliberately one fixed command; it does not accept model-provided shell
arguments, install dependencies, or modify files by design. Tests themselves
are arbitrary workspace code and can have side effects, so install and grant
the process operation only for a trusted workspace. The host's command policy,
explicit executable grant and process limits still apply.

Install **Test runner · Node.js** from `/addons`. Use the `vain_test` model tool
or `/addon vain-test.test`. This MVP does not auto-detect Jest, Vitest or other
frameworks and reports the bounded process output and exit status.
