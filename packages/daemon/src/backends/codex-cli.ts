import { execFile } from "node:child_process";
import type { BackendClass, BackendId } from "@byollm/protocol";
import { childEnv, resolveCliLaunch } from "./claude-cli.js";
import { isAuthFailure, runProcessJob } from "./process-backend.js";
import { quotaBlock, type Observation } from "./quota.js";
import { modelRefusal } from "./model-refusal.js";
import { loginCommandFor } from "../login.js";
import type {
  StopReasonMapping,
  Backend,
  BackendErrorCode,
  BackendHealth,
  BackendRequest,
  BackendResult,
} from "./types.js";

/**
 * The exact argv this backend ever runs, minus the model.
 *
 * A frozen literal, not a builder, so there is no code path that appends to it
 * and no mechanism to pass job-supplied arguments
 * ({@link MUSTS.NO_SHELL_INTERPOLATION}).
 *
 * **Codex is an agent, and byollm_004 §2 says the model gets no tools.** That
 * is not a default here — it is a list of switches, and every one of them was
 * verified against the shipped binary rather than read off a help page. The
 * default feature set of `@openai/codex` 0.149 has `shell_tool`,
 * `unified_exec`, `browser_use`, `browser_use_full_cdp_access`, `computer_use`,
 * `hooks`, `plugins`, `apps`, `multi_agent`, `image_generation` and
 * `skill_search` all *stable and on*. A backend that shipped without disabling
 * them would have handed any site the owner trusts a shell and a browser on the
 * owner's machine.
 *
 * How it was verified, because "we passed some flags" is not evidence: a canary
 * string was written to a file in the child's directory and the model was asked
 * to read it. With these flags it answers that it has no file-reading tool and
 * the canary never appears; with them removed it returns the canary verbatim.
 * The control is the half that matters — without it the test would pass against
 * a model that was merely being agreeable. `codex-tools-disabled.test.ts` keeps
 * that check runnable rather than a memory.
 *
 * - `exec` — the non-interactive subcommand; answers and exits.
 * - `--json` — a terminal event decides the outcome. Codex can report
 *   `turn.failed` and still exit zero, so process status is not success.
 * - `--skip-git-repo-check` — **required**, not hygiene. Codex refuses to run
 *   outside a trusted git directory, and byollm_004 §2 requires the child's cwd
 *   be an empty scratch dir, which never is one. Without this every job fails
 *   before the model is reached.
 * - `-s read-only` — the sandbox for model-generated commands. Belt to the
 *   braces of the disables above: if a future release renames a feature flag,
 *   this still bounds what a tool could do.
 * - `--ephemeral` — a job leaves no session behind.
 * - `--ignore-user-config` — the owner's own `config.toml` does not reach this
 *   child. A daemon whose behaviour changed because a person edited their
 *   personal Codex settings would be a daemon whose guarantees are advisory.
 * - `--color never` — plain bytes, no escape sequences to misparse.
 */
const FIXED_ARGV = Object.freeze([
  "exec",
  "--json",
  "--skip-git-repo-check",
  "-s",
  "read-only",
  "--ephemeral",
  "--ignore-user-config",
  "--color",
  "never",
  "--disable",
  "shell_tool",
  "--disable",
  "unified_exec",
  "--disable",
  "browser_use",
  "--disable",
  "browser_use_external",
  "--disable",
  "browser_use_full_cdp_access",
  "--disable",
  "computer_use",
  "--disable",
  "hooks",
  "--disable",
  "plugins",
  "--disable",
  "apps",
  "--disable",
  "multi_agent",
  "--disable",
  "image_generation",
  "--disable",
  "skill_search",
]);

/** The argv for one call, model included. Frozen, and never payload-derived. */
export function codexArgv(model: string): readonly string[] {
  return Object.freeze([...FIXED_ARGV, "--model", model]);
}

/** The meaning of one complete `codex exec --json` stream. */
export type CodexOutput =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      readonly code: BackendErrorCode;
      readonly message: string;
      /**
       * When the CLI expects to be back — 019 §3.2, carried not dropped.
       *
       * This shape had no such field, so a Codex quota block arrived without
       * the clock `quota.ts` had just parsed out of it. The runner then
       * released the service on the next detection pass: a five-hour block
       * would withdraw for seconds, re-advertise, and fail again forever, so
       * the fast failover never engaged for the one CLI the corpus has
       * actually observed. The runner tests missed it because they injected
       * `until` on a synthetic backend rather than reading a real transcript.
       */
      readonly until?: number | undefined;
    };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** One bounded line from a provider diagnostic, for the device owner only. */
function diagnostic(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = Array.from(value, (character) => {
    const codeUnit = character.charCodeAt(0);
    return codeUnit <= 31 || codeUnit === 127 ? " " : character;
  })
    .join("")
    .trim()
    .slice(0, 2_000);
  return text === "" ? undefined : text;
}

function failureMessage(event: Record<string, unknown>): string {
  const error = record(event["error"]);
  return (
    diagnostic(event["message"]) ??
    diagnostic(error?.["message"]) ??
    "codex reported an error"
  );
}

function classifyFailure(
  message: string,
  now: number,
  corpus?: readonly Observation[],
): {
  readonly code: BackendErrorCode;
  readonly until?: number | undefined;
} {
  /*
   * Quota first, and from the shared corpus rather than from patterns typed
   * here — byollm_019 §3.1, ruled 2026-09-03.
   *
   * This function shipped with three patterns: one met on a real machine and
   * two that were plausible English nobody had seen. The ruling is that the
   * corpus admits observed strings only and that an empty corpus is legal,
   * because the failure modes are not symmetric — a phrase we have not met
   * changes nothing, and a phrase we invented withdraws a service that works.
   * The two guesses are gone; the observed one moved to `quota.ts`, where
   * both CLIs read it and where an addition carries its date and version.
   *
   * Gated on Codex's *own* definition of failure, which is what this whole
   * file exists to establish: a terminal `error` or `turn.failed` event, not
   * the exit status. A quota block that exits zero — the shape this adapter
   * was written for — would be invisible to the machinery built for it if
   * this read the exit code.
   */
  const blocked = quotaBlock(message, now, corpus);
  if (blocked !== undefined) {
    return {
      code: "quota-exhausted",
      ...(blocked.until === undefined ? {} : { until: blocked.until }),
    };
  }
  if (isAuthFailure(message)) {
    return { code: "unauthorized" };
  }
  /* The model refused — #11174 line (b), from the recorded Codex 0.149.1
     sentence only. Read from the same terminal event as the two above, so a
     model's answer that quotes the sentence cannot withdraw anything. */
  if (modelRefusal(message) !== undefined) {
    return { code: "model-not-found" };
  }
  return { code: "backend-error" };
}

/**
 * Interpret Codex's JSONL stream without trusting its process exit status.
 *
 * Codex can emit `error` and `turn.failed` and still exit zero. Treating that
 * status as success hands the provider's failure text to the site as though it
 * were a model answer. A run succeeds only when the stream contains
 * `turn.completed`; a terminal error wins when it appears first.
 *
 * Unknown and malformed rows are inert. Model prose is read only from
 * `item.completed` and is never searched for error words, so an answer that
 * discusses a usage limit cannot withdraw working capacity.
 */
export function parseCodexOutput(
  output: string,
  /**
   * The clock, injectable — and not for convenience.
   *
   * The quota corpus drops a "try again at" that has already passed, because
   * a stale clock brings somebody back to a machine that is still blocked.
   * Read from `Date.now()` inside, the one observed transcript we hold stops
   * exercising that path the day after it was captured: the test would go
   * green having proved nothing, on a schedule.
   */
  now: number = Date.now(),
  /** The observations to classify against — see `quota.ts` on why. */
  corpus?: readonly Observation[],
): CodexOutput {
  const messages: string[] = [];

  for (const line of output.split(/\r?\n/u)) {
    if (line.trim() === "") continue;

    let event: Record<string, unknown> | undefined;
    try {
      event = record(JSON.parse(line) as unknown);
    } catch {
      continue;
    }
    if (event === undefined) continue;

    const type = event["type"];
    if (type === "item.completed") {
      const item = record(event["item"]);
      if (item?.["type"] === "agent_message") {
        const text = item["text"] ?? item["message"];
        if (typeof text === "string" && text !== "") messages.push(text);
      }
      continue;
    }

    if (type === "error" || type === "turn.failed") {
      const detail = failureMessage(event);
      const classified = classifyFailure(detail, now, corpus);
      return {
        ok: false,
        ...classified,
        message: `the codex CLI failed: ${detail}`,
      };
    }

    if (type === "turn.completed") {
      return { ok: true, text: messages.join("\n") };
    }
  }

  return {
    ok: false,
    code: "backend-error",
    message: "the codex CLI ended without a terminal event",
  };
}

/**
 * The process-class backend for OpenAI's Codex CLI, on the owner's ChatGPT
 * plan.
 *
 * Subscription-class, so its offer scope is locked to its owner
 * ({@link MUSTS.SUBSCRIPTION_SELF_LOCK}) — one account runs one person's work.
 * That lock is doing more here than it does for `claude-cli`: it is the floor
 * under the tool disables above, so that even a future release which renames a
 * flag out from under us cannot expose the owner's machine to *other people's*
 * prompts. It does not bound the sites the owner has consented to, which is why
 * the disables are verified rather than trusted.
 */
/**
 * The remedy, from the one place that decides what we would run.
 *
 * A function rather than an inline expression so the `undefined` case is
 * handled once and loudly: `loginCommandFor` returns `undefined` for a backend
 * with nothing to spawn, and codex is not one — a silent `??` fallback here
 * would be a second hard-coded copy of the argv, which is the thing being
 * removed.
 */
function signInRemedy(): string {
  const command = loginCommandFor("codex-cli");
  if (command === undefined) {
    throw new Error("codex-cli has no login command, which cannot happen");
  }
  return `run \`${command.argv.join(" ")}\``;
}

export type Semver = readonly [number, number, number];

/**
 * `codex-cli 0.172.0` → `[0, 172, 0]` — #12051.
 *
 * The first three dotted numbers on the first line. Anything without them is
 * `undefined`: a version this cannot read is not a version below the floor,
 * and the reader says which it was.
 */
export function parseCodexVersion(text: string): Semver | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text.trim().split(/\r?\n/)[0] ?? "");
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export class CodexCliBackend implements Backend {
  /**
   * Nothing to read — checked by running it (byollm_021).
   *
   * A complete `codex exec --json` stream on this machine is four events:
   * `thread.started`, `turn.started`, `item.completed` carrying the text, and
   * `turn.completed` carrying token usage. **`turn.completed` has counts and
   * no stop reason**, which is the near-miss worth writing down: it is the
   * event that would carry one, and it does not.
   */
  readonly stopReasons: StopReasonMapping = {
    kind: "unavailable",
    why: "`codex exec --json` ends with turn.completed, which carries token usage and no stop reason",
  };

  readonly id: BackendId = "codex-cli";
  readonly class: BackendClass = "process";
  /**
   * The remedy an owner is shown, derived from the command we would run —
   * B148.
   *
   * This said `run \`codex login\``, which is the flow that **hangs** on any
   * machine without a browser and a loopback listener: a hosted box, a
   * server, a container, an SSH session. Two places describing one sign-in,
   * and only one of them was corrected when the flow changed — so this asks
   * the one that decides rather than restating it.
   *
   * `claude-cli`'s remedy is deliberately NOT derived the same way: it says
   * *"run `claude` in a terminal"* under B047's print-not-spawn ruling, which
   * is a different instruction for a different reason, and it is not broken.
   */
  readonly signIn = signInRemedy();
  readonly #binary: string;

  /**
   * @param binary - which executable to run. Defaults to `codex` and is **not
   * reachable from configuration**, exactly as for `claude-cli`: it exists so
   * the adversarial suite can substitute a probe that reports the argv,
   * environment, cwd and stdin it actually received.
   */
  constructor(binary = "codex") {
    this.#binary = binary;
  }

  async health(): Promise<BackendHealth> {
    const version = await new Promise<string | null>((resolve) => {
      // execFile, never exec: no shell is involved even for our own fixed
      // arguments.
      const launch = resolveCliLaunch(this.#binary, "@openai/codex");
      execFile(
        launch.command,
        [...launch.prefixArgs, "--version"],
        { timeout: 10_000, env: childEnv() },
        (error, stdout) => {
          resolve(error ? null : stdout.trim());
        },
      );
    });

    if (version === null) {
      return {
        healthy: false,
        models: [],
        detail:
          "the `codex` CLI is not installed or not on PATH " +
          "(npm i -g @openai/codex)",
      };
    }
    /* The version is kept, parsed — #12051. It was read and thrown away;
       `byollm services add-models` holds OpenAI's models to a floor of it
       (#11174 line 7 ii). A line that does not parse is kept as text, and
       the service is as healthy as it was. */
    const semver = parseCodexVersion(version);
    // `--version` succeeds whether or not anybody has signed in, so this
    // reports installed rather than ready, and the distinction is deliberate.
    // An unauthenticated CLI exits non-zero with an empty stdout on the first
    // real call, which surfaces as `backend-error` on that job — visible, and
    // attributable. Probing auth here would mean a network round trip on every
    // heartbeat to answer a question the first job answers for free.
    return {
      healthy: true,
      models: [],
      version: { text: version, ...(semver === undefined ? {} : { semver }) },
    };
  }

  /**
   * One real, tiny call — the half of the auth gate codex never had.
   *
   * `health()` runs `--version`, which answers "is the binary here" and was
   * never the question. Without a `canary` the detector returns
   * `answers: undefined` — *not asked* — and that is deliberately not `false`
   * everywhere it is read, so a signed-out codex sailed through `byollm
   * setup`, through `connect`, and through `byollm model`, and every job it
   * was given failed.
   *
   * The gate that stops a logged-out Claude has named codex in its copy since
   * the day it shipped. This is the method that makes the sentence true.
   *
   * Identical in shape to the claude backend's, and deliberately so: one
   * definition of "can it answer", which is a real call and not a version
   * string. It costs a handful of tokens against the owner's own
   * subscription, at setup and at daemon start rather than per heartbeat.
   */
  async canary(model: string): Promise<BackendHealth> {
    const result = await this.execute({
      model,
      prompt: "Reply with the single word: ok",
      timeoutMs: 30_000,
      /*
       * Enough for the answer *and the envelope it arrives in*, and small
       * enough that a chatty model cannot make this expensive.
       *
       * This number is coupled to `FIXED_ARGV`, which is why it is not 256
       * any more. Under `--json` the CLI spends about 340 bytes saying "ok":
       * a thread id, two turn rows and a usage record wrap a two-character
       * answer. A budget overrun is not a truncated answer here — the child
       * is killed and the call returns `output-too-large`, which this canary
       * would read as "cannot answer" and report against a machine that
       * answers fine. Anything that changes the output format has to revisit
       * this line.
       */
      maxOutputBytes: 8 * 1024,
      signal: new AbortController().signal,
    });
    return result.ok
      ? { healthy: true, models: [] }
      : {
          healthy: false,
          models: [],
          detail: result.message,
          failure: result.code,
        };
  }

  async execute(request: BackendRequest): Promise<BackendResult> {
    const started = Date.now();
    const result = await runProcessJob({
      launch: resolveCliLaunch(this.#binary, "@openai/codex"),
      argv: codexArgv(request.model),
      env: childEnv(),
      displayName: "the codex CLI",
      request,
      started,
    });
    if (!result.ok) return result;

    const outcome = parseCodexOutput(result.text);
    return { ...outcome, durationMs: result.durationMs };
  }
}
