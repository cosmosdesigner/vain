# vain-docs

Generates a Markdown API-reference draft from JavaScript/TypeScript
declarations and adjacent documentation comments in one user-selected source file. It reads
only source files through Vain's guarded workspace broker and returns Markdown
in the conversation; it does not write or publish files. Review generated
content for correctness before committing or publishing it.

Install **Source documentation · Markdown** from `/addons` and explicitly
grant workspace read scope. This first version is a bounded, dependency-free
declaration/comment extractor, not a compiler or AST parser; it scans at most
40 declarations per invocation.
