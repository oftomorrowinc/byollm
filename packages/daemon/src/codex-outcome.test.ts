import { describe, expect, it } from "vitest";
import { codexArgv, parseCodexOutput } from "./backends/codex-cli.js";
import type { Observation } from "./backends/quota.js";

/** This file's own strings, so an empty shipped corpus stays legal. */
const FIXTURE: readonly Observation[] = [
  {
    pattern: /\busage limit\b/iu,
    seenOn: "fixture",
    seenAt: "2026-09-04",
    verbatim: "You've hit your usage limit.",
  },
];

const stream = (...events: unknown[]): string =>
  events.map((event) => JSON.stringify(event)).join("\n");

describe("codex terminal outcomes", () => {
  it("asks Codex for machine-readable events", () => {
    expect(codexArgv("gpt-5")).toContain("--json");
  });

  it("returns agent messages only after turn.completed", () => {
    const outcome = parseCodexOutput(
      stream(
        { type: "thread.started", thread_id: "thread_1" },
        {
          type: "item.completed",
          item: { type: "agent_message", text: "first" },
        },
        {
          type: "item.completed",
          item: { type: "agent_message", text: "second" },
        },
        { type: "turn.completed", usage: { input_tokens: 12 } },
      ),
    );

    expect(outcome).toEqual({ ok: true, text: "first\nsecond" });
  });

  it("does not turn a zero-exit usage failure into a successful answer", () => {
    const outcome = parseCodexOutput(
      stream(
        {
          type: "error",
          message:
            "You've hit your usage limit. Try again at Sep 3rd, 2026 8:28 AM.",
        },
        {
          type: "turn.failed",
          error: { message: "You've hit your usage limit." },
        },
      ),
      Date.parse("2026-09-03T06:00:00"),
      FIXTURE,
    );

    expect(outcome).toMatchObject({
      ok: false,
      code: "quota-exhausted",
    });
  });

  it("classifies a structured authentication failure", () => {
    expect(
      parseCodexOutput(
        stream({
          type: "turn.failed",
          error: { message: "Not logged in. Please log in to continue." },
        }),
      ),
    ).toMatchObject({ ok: false, code: "unauthorized" });
  });

  it("keeps an ordinary provider failure generic", () => {
    expect(
      parseCodexOutput(
        stream({
          type: "turn.failed",
          error: { message: "the upstream connection closed" },
        }),
      ),
    ).toMatchObject({ ok: false, code: "backend-error" });
  });

  it("recognizes the diagnostic somebody actually met", () => {
    /* The observed one, and the only one. This test used to run a table of
       three: "usage limit", met on a real machine, and two plausible English
       phrases nobody had seen. Ruled 2026-09-03 — the corpus admits observed
       strings only, and an empty corpus is legal, because a phrase we have
       not met changes nothing while a phrase we invented withdraws a service
       that works. The control characters are here because the diagnostic is
       sanitised before it is read. */
    expect(
      parseCodexOutput(
        stream({
          type: "error",
          message: "\u0000 You've hit your usage limit.\u007f",
        }),
        Date.parse("2026-09-03T06:00:00"),
        FIXTURE,
      ),
    ).toMatchObject({
      ok: false,
      code: "quota-exhausted",
    });
  });

  it("carries the clock the message named, all the way out", () => {
    /**
     * S1, found by CW reading the code — 2026-09-04.
     *
     * `quota.ts` parsed "Try again at ..." and this shape had nowhere to put
     * it, so a Codex quota block arrived without its clock. The runner then
     * released the service on the next detection pass: Todd's five-hour block
     * would withdraw for seconds, re-advertise, and fail again forever — the
     * fast failover never engaging for the one CLI the corpus has actually
     * observed.
     *
     * The stream below is the real event shape, captured from codex-cli
     * 0.149.1 on 2026-09-03, carrying the observed quota sentence. Not a
     * synthetic backend handed an `until` I typed: the number has to come out
     * of the text, which is the step that was missing.
     */
    // The morning the transcript was captured, so the block is still ahead.
    const outcome = parseCodexOutput(
      stream(
        { type: "thread.started", thread_id: "01a06a20-e1d8-7fe0-b5eb-3594" },
        { type: "turn.started" },
        {
          type: "error",
          message:
            "You've hit your usage limit. Try again at Sep 3rd, 2026 8:28 AM.",
        },
        {
          type: "turn.failed",
          error: {
            message:
              "You've hit your usage limit. Try again at Sep 3rd, 2026 8:28 AM.",
          },
        },
      ),
      Date.parse("2026-09-03T06:00:00"),
      FIXTURE,
    );

    expect(outcome).toMatchObject({
      ok: false,
      code: "quota-exhausted",
      until: Date.parse("2026-09-03T08:28:00"),
    });
  });

  it("says nothing about a clock the message did not name", () => {
    /* The control. A block with no time must arrive without one rather than
       with a guess — a wrong clock brings somebody back to a machine that is
       still blocked, having been told it would not be. */
    const outcome = parseCodexOutput(
      stream({ type: "error", message: "You've hit your usage limit." }),
      Date.parse("2026-09-03T06:00:00"),
      FIXTURE,
    );
    expect(outcome).toMatchObject({ ok: false, code: "quota-exhausted" });
    expect(outcome).not.toHaveProperty("until");
  });

  it("ignores non-events and accepts the agent-message compatibility field", () => {
    expect(
      parseCodexOutput(
        stream(
          null,
          [],
          "notice",
          {
            type: "item.completed",
            item: { type: "agent_message", text: "" },
          },
          {
            type: "item.completed",
            item: { type: "agent_message", message: "answer" },
          },
          { type: "turn.completed" },
        ),
      ),
    ).toEqual({ ok: true, text: "answer" });
  });

  it("uses a bounded generic diagnostic when Codex omits one", () => {
    expect(parseCodexOutput(stream({ type: "error", error: [] }))).toEqual({
      ok: false,
      code: "backend-error",
      message: "the codex CLI failed: codex reported an error",
    });
  });

  it("requires a terminal event even when the process exited zero", () => {
    expect(
      parseCodexOutput(
        [
          "not json",
          JSON.stringify({ type: "thread.started", thread_id: "thread_1" }),
          JSON.stringify({ type: "item.completed", item: { type: "noise" } }),
        ].join("\n"),
      ),
    ).toEqual({
      ok: false,
      code: "backend-error",
      message: "the codex CLI ended without a terminal event",
    });
  });

  /* Observed, not imagined: codex-cli 0.149.1, asked for a model a ChatGPT
     account cannot use. Recorded verbatim because it is the only sample of
     the real failure shape we hold — the provider's HTTP error stringified
     whole into `message`. It is a refusal of one model, not a statement
     about the subscription: neither quota nor sign-in, and since #11174
     part 5 B it is `model-not-found`, which withdraws that one service and
     lets a Default step down. */
  it("keeps an observed provider refusal out of the quota class", () => {
    const observed = JSON.stringify({
      type: "error",
      status: 400,
      error: {
        type: "invalid_request_error",
        message:
          "The 'gpt-5-codex' model is not supported when using Codex with a ChatGPT account.",
      },
    });

    expect(
      parseCodexOutput(
        stream(
          { type: "error", message: observed },
          { type: "turn.failed", error: { message: observed } },
        ),
      ),
    ).toMatchObject({ ok: false, code: "model-not-found" });
  });

  it("never classifies model prose as a provider failure", () => {
    expect(
      parseCodexOutput(
        stream(
          {
            type: "item.completed",
            item: {
              type: "agent_message",
              text: "A usage limit is a cap imposed by a provider.",
            },
          },
          { type: "turn.completed" },
        ),
      ),
    ).toEqual({
      ok: true,
      text: "A usage limit is a cap imposed by a provider.",
    });
  });
});
