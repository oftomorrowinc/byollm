# Codex's list of models (#12051)

`models_cache.json` is cut down from the file attached to #11172: Codex
0.172.0's `~/.codex/models_cache.json` on Todd's Mac, 2026-11-25. It keeps
only the fields `codex-models.ts` reads (`slug`, `display_name`,
`visibility`) for five of its twelve models, three `list` and both `hide`,
plus `fetched_at` and `client_version` to show the shape. `identity` and
`etag` are left out.
