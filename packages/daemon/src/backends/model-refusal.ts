import type { Observation } from "./quota.js";

/**
 * Did the CLI refuse the model it was asked for — #11174 part 5 B, line (b).
 *
 * A subscription CLI that is signed in and healthy can still refuse one
 * model: an id the vendor retired overnight, an id the plan does not reach,
 * an id this version of the CLI does not know yet. Every one of those used to
 * be `backend-error`, which the runner deliberately does nothing about, so
 * the service stayed advertised and every job sent to it failed until a
 * restart.
 *
 * **Observed strings only**, the rule `quota.ts` states and for the same
 * reason. A phrase we have not met changes nothing — the failure stays
 * `backend-error` and the service stays advertised, as before. A phrase we
 * invented that matched something else would withdraw a service that works.
 *
 * What this does NOT claim is why the model was refused. Codex 0.149.1's
 * sentence reads like a plan problem and was not one: the same account
 * answered for the same id minutes later on 0.172.0 (#71566). So a match here
 * says "this model did not answer", never "your plan does not include it".
 *
 * Read only from a failure diagnostic, after the adapter has already decided
 * the call failed — never from a model's answer.
 */
const OBSERVED: readonly Observation[] = [
  {
    /*
     * A model id that does not exist, asked of Claude Code with the daemon's
     * own argv and environment (#12049). Exit 1. This line on stdout; on
     * stderr a context-window warning naming the id, which is not matched —
     * it is printed for any id the CLI does not recognise, including real
     * ones newer than the CLI. The JSON form of the same call showed
     * `api_error_status: 404`, `not_found_error`, zero tokens and
     * `total_cost_usd: 0`: the refusal came before any model ran.
     */
    pattern:
      /\bthere's an issue with the selected model \(.+\)\. it may not exist or you may not have access to it\b/iu,
    seenOn: "claude-code 2.1.332",
    seenAt: "2026-12-04",
    verbatim:
      "There's an issue with the selected model (claude-byollm-no-such-model-12049). It may not exist or you may not have access to it. Run --model to pick a different model.",
  },
  {
    /*
     * A real id the CLI was too old to reach — Todd's Mac, #71566 on #10867.
     * HTTP 400 before inference, and none of the "tokens used" lines the same
     * loop printed for every id after the update.
     */
    pattern:
      /\bthe '[^']+' model is not supported when using codex with a chatgpt account\b/iu,
    seenOn: "codex-cli 0.149.1",
    seenAt: "2026-11-25",
    verbatim:
      'ERROR: {"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'gpt-6.2-astra\' model is not supported when using Codex with a ChatGPT account.","code":"model_not_found","subreason":"model_not_in_accessible_catalog"}}',
  },
];

/**
 * The line of a failure diagnostic that refused the model, or `undefined`.
 *
 * The line rather than a yes or no, because it is the sentence the owner is
 * shown: Claude Code's first line on stderr is a warning about context
 * windows, and quoting that as the reason would explain nothing.
 */
export function modelRefusal(
  output: string,
  /** Which observations to match. Tests own their own strings. */
  corpus: readonly Observation[] = OBSERVED,
): string | undefined {
  for (const line of output.split(/\r?\n/u)) {
    if (corpus.some((seen) => seen.pattern.test(line))) return line.trim();
  }
  return undefined;
}

/** What the corpus holds, for the test that proves each entry matches. */
export const observedModelRefusals = OBSERVED;
