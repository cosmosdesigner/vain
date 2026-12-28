# vain-search

Offline workspace source search using deterministic sparse token and
character-ngram vectors. It runs in the isolated add-on guest, needs no model,
download or network access, and returns ranked source excerpts. This is a
lightweight local retrieval baseline, not a neural embedding model.

Install **Search · local vectors** from `/addons` and explicitly grant the
workspace search scope. Results can include private source and enter
the conversation; review outbound previews when using a remote model.

The current guest budget searches up to eight query terms using the host's
bounded literal-search service. VCS metadata, dependency
trees, sensitive paths, links, binary and oversized files remain excluded by
the host.
