# Recorded model refusals (#12049, under #11174)

What each CLI printed when it refused a model, word for word. Every phrase
`backends/model-refusal.ts` matches comes from a file here.

| File | CLI | Case | Exit | Reached a model |
| --- | --- | --- | --- | --- |
| `claude-code-2.1.332.stdout.txt`, `.stderr.txt` | Claude Code 2.1.332 | a model id that does not exist (`claude-byollm-no-such-model-12049`), asked with the daemon's own argv and environment on 2026-12-04 | 1 | No. The same call with `--output-format json` returned `api_error_status: 404`, `not_found_error`, every token count 0, `total_cost_usd: 0`, `duration_api_ms: 0`. |
| `codex-cli-0.149.1.txt` | Codex CLI 0.149.1 | a real id (`gpt-6.2-astra`) the CLI was too old to reach. Todd's Mac, 2026-11-25, pasted on #10867 (#71566). The same account answered for the id on 0.172.0 minutes later. | not recorded | No. HTTP 400 `invalid_request_error`, and no "tokens used" line, which the same loop printed for every successful id. |

Not recorded: a Codex refusal of an id that does not exist. Codex is not
installed or signed in on the machine that built #12049. Nothing is on
record from Claude Code for a real model that a plan does not reach.
