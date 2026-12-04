import type { BackendId } from "@byollm/protocol";

/**
 * One sentence about a service, for the three surfaces its owner reads.
 *
 * Your Devices, `byollm status`, and the daemon's own output all answer the
 * same question — can this thing do its job, and if not what do I run — so
 * they say it in one string rather than three that drift.
 *
 * The person this is for is the owner, and only the owner. A site gets a class
 * and a fixed sentence and never this; the CLI's own words quote paths,
 * usernames and account emails, and they name which backend answered, which
 * is what the disclosure fence exists to prevent.
 */

/** What asking the backend produced. */
export type ServiceState =
  /** Ran a real call and answered. */
  | { readonly kind: "answers"; readonly model: string }
  /** The binary is there; the credentials are not. */
  | { readonly kind: "signed-out"; readonly detail?: string | undefined }
  /**
   * Signed in, and this model did not answer its check — #11174 line 7 ix.
   *
   * Every failed check was called "signed out", whatever the CLI said, and
   * sent somebody to a terminal to sign in to an account that was fine. This
   * is the state for every failure the CLI's words do not show to be a
   * sign-in: a refused model, a timeout, a crash. It offers no remedy,
   * because there is not one to offer from here, and it never says the plan
   * lacks the model — #10860 point 3: a model that did not answer is "not
   * checked", never "not on your plan". Codex 0.149.1 refused a model in
   * words that read like a plan problem and was only out of date (#71566).
   *
   * Withdrawn, not paused: it is out of the capabilities so a Default steps
   * down a level, and it is checked again each minute until it answers.
   */
  | {
      readonly kind: "not-answering";
      readonly model: string;
      /** The CLI's own line, owner-only. */
      readonly detail?: string | undefined;
      /** Epoch ms of the first failure in this run of failures. */
      readonly since?: number | undefined;
    }
  /** The config names a binary this machine does not have. */
  | { readonly kind: "missing" }
  /**
   * Installed here, not running, and startable — B056 / D4.
   *
   * Advertised, unlike `missing`, because it IS available: one spawn away,
   * and the daemon starts it when a job arrives (B050). Its own kind rather
   * than reusing `missing` or `unknown`, because this is the one state where
   * the machine ADVERTISES the service — and a service advertised while
   * `status` calls it "not found on this device" is a machine disagreeing
   * with itself on two screens.
   */
  /**
   * Stopped, and nothing here knows how to start it — B098.
   *
   * Distinct from `missing`, which means the program is not on this machine.
   * Conflating them told an owner to install software that was already
   * installed, which is an afternoon spent on a fix that was never the
   * problem.
   */
  | {
      readonly kind: "unstartable";
      readonly model: string;
      /**
       * The type byollm WOULD start at this service's address — B098's offer,
       * carried to the screen people look at.
       *
       * Todd, 10-05, after a reboot: `glm-5.2` is `openai-http` at
       * `127.0.0.1:11434`, and this line told him only "start it yourself".
       * He read it as on-demand start having broken. It had not — only
       * `type: "ollama"` is ever started, ruled 09-10, offered not inferred —
       * and `byollm diagnose` already printed the one-field fix. `status`
       * did not, and `status` is what people read.
       *
       * Set by the daemon from `startableAt` (local-server.ts), the same function
       * diagnose asks, and only when that provider is installed here: an
       * offer to retype a service into one that would then read "not found"
       * is a remedy that moves the problem. Optional, and absent means no
       * offer — a file written before this field existed says what it always
       * said.
       */
      readonly startableAs?: BackendId | undefined;
    }
  | {
      readonly kind: "stopped";
      readonly model: string;
      /**
       * Whether anything on this device will actually start it — B087.
       *
       * The comment above says "the daemon starts it when a job arrives
       * (B050)", and until this field existed that was not true: the starter
       * is behind a `spawnServer` seam nothing passes, so a stopped server
       * was advertised and a job routed to it reached nothing listening —
       * the claimed-then-failed outcome B056's own ruling forbids.
       *
       * Optional, and absent means NO. `byollm status` is a different
       * process reading what the daemon wrote, so a file written before this
       * field existed is read by a daemon that has it — and the honest
       * default for "I cannot tell whether anything starts this" is not to
       * promise that something will.
       */
      readonly starts?: boolean | undefined;
    }
  /**
   * Signed in, healthy, and out of quota until further notice — 019 §3.2.
   *
   * Its own state because its remedy is the opposite of signed-out's: this
   * one needs **time and nothing else**, and there is nothing for the owner
   * to go and do. Rendering it as "needs sign-in" would send somebody to a
   * terminal to fix an account that is working perfectly.
   */
  | {
      readonly kind: "blocked";
      readonly detail?: string | undefined;
      /** Epoch ms the CLI expects to be back, when it said so. */
      readonly until?: number | undefined;
    }
  /**
   * Nobody asked, because there was nothing to ask with.
   *
   * Not a failure and not a success. A backend with no canary — an HTTP model
   * server, say — has no credentials of its own to check, and rendering this
   * as "cannot answer" would tell every local-server owner their model was
   * broken. Not asked is not no, the same way an empty variable is not a
   * configured one.
   */
  | { readonly kind: "unknown"; readonly model: string };

/**
 * A service's state plus the remedy its backend supplies.
 *
 * Kept together because they are learned together — at probe time, from the
 * backend instance that knows both — and needed together, by every surface
 * that renders a line. A caller looking the remedy up later would be looking
 * it up from somewhere that does not know which backend this service used.
 */
export interface ServiceReport {
  readonly state: ServiceState;
  readonly signIn?: string | undefined;
}

export interface ServiceLine {
  /** The single line. */
  readonly line: string;
  /** The backend's own words, shown muted beneath. Owner-only. */
  readonly detail?: string | undefined;
}

/**
 * The template, once.
 *
 * `device` is in every sentence on purpose: somebody with three machines
 * reading their dashboard needs to know which one to go and fix, and "run
 * claude in a terminal" is useless advice if it is the wrong terminal.
 */
export function serviceLine(input: {
  readonly service: string;
  readonly device: string;
  readonly state: ServiceState;
  /** How this backend is signed in, from the backend itself. */
  readonly signIn?: string | undefined;
  /** What removes it, for a binary that is gone. */
  readonly removeWith?: string | undefined;
}): ServiceLine {
  const { service, device, state } = input;
  switch (state.kind) {
    case "answers":
      return { line: `${service} — ${state.model}` };
    case "unknown":
      // No auth sentence at all: health as it was before any of this existed.
      return { line: `${service} — ${state.model}` };
    case "signed-out": {
      const remedy = input.signIn ?? "sign it in";
      return {
        line: `${service} — needs sign-in on ${device}: ${remedy}`,
        ...(state.detail === undefined ? {} : { detail: state.detail }),
      };
    }
    case "not-answering": {
      /* Which model, that it did not answer, since when, and that the device
         keeps trying — the four things somebody needs to decide whether to
         wait or to change the model. No sign-in, and no plan. */
      const since =
        state.since === undefined ? "" : ` since ${clockTime(state.since)}`;
      return {
        line:
          `${service} — ${state.model} did not answer its check on ` +
          `${device}${since}; not offered, and ${device} tries it again ` +
          `every minute`,
        ...(state.detail === undefined ? {} : { detail: state.detail }),
      };
    }
    case "stopped":
      /* Not a problem and not a promise of speed. It says the two things
         somebody needs: nothing is wrong, and the first job pays for the
         start.

         And only when a start is actually going to happen — B087. The
         parenthetical was printed unconditionally while nothing could start
         anything, which is a promise the device could not keep, on the one
         screen an owner checks to find out what their device is doing. */
      return {
        line:
          `${service} — ${state.model}, not running` +
          (state.starts === true
            ? " (starts when a job needs it)"
            : " — start it to offer it"),
      };
    case "missing": {
      const remove = input.removeWith ?? `remove it from ~/.byollm/config.json`;
      return {
        line: `${service} — not found on ${device}: install it, or ${remove}`,
      };
    }
    case "unstartable":
      /**
       * Not running, and this device has no way to start it — B098.
       *
       * Split out of `missing`, which said *"not found on this device:
       * install it"* about software that was installed and running. Todd's
       * services are `openai-http` at loopback addresses; `startCommandFor`
       * knows a command for `ollama` only, so they were unstartable and got
       * told they were absent.
       *
       * The sentence ends in what a person can actually do. Usually there
       * is no knob, and inventing one would be the invented-remedy mistake
       * byollm_021 names, so it says the true thing: start it yourself.
       *
       * When there IS one, it says that too — B098's offer. A service at
       * Ollama's address typed `openai-http` is one field from being started
       * on demand, and diagnose knew it while this line said nothing. Not
       * `byollm services manage`: that screen retypes a service only when a
       * probe identifies the server answering, and this line exists because
       * nothing is answering.
       */
      return {
        line:
          `${service} — ${state.model}, not running, and ${device} cannot ` +
          `start it for you: start it yourself, then it will be offered` +
          (state.startableAs === undefined
            ? ""
            : ` — or set "type": "${state.startableAs}" on it in ` +
              `~/.byollm/config.json and byollm will start it for you`),
      };
    case "blocked": {
      /* No remedy, because there is not one — and saying so is the point.
         Every other sentence here ends in something to run. This one ends in
         a time, or in nothing, and both are more use than an instruction that
         cannot help. */
      const when =
        state.until === undefined
          ? "it needs time, not a fix"
          : `back around ${clockTime(state.until)}`;
      return {
        line: `${service} — out of quota on ${device}: ${when}`,
        ...(state.detail === undefined ? {} : { detail: state.detail }),
      };
    }
  }
}

/**
 * A time somebody can act on, in their own timezone.
 *
 * Local because this line is read by one person on one machine, and the CLI
 * that produced the time meant the same clock they are looking at. No date
 * unless it is not today: "back around 8:28 AM" is what somebody needs when
 * the block lifts this afternoon, and a full timestamp is noise around it.
 */
function clockTime(at: number): string {
  const when = new Date(at);
  const time = when.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
  const today = new Date().toDateString() === when.toDateString();
  return today
    ? time
    : `${when.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}

/**
 * Every service as the owner's surfaces print it — the block, not the line.
 *
 * Lives here rather than in the CLI because it is rendering, and rendering
 * that sits inside a two-thousand-line command file is rendering nobody
 * tests. `byollm connect` and the daemon both print exactly this.
 */
export function renderServices(
  states: ReadonlyMap<string, ServiceReport>,
  device: string,
): string[] {
  const lines: string[] = [];
  for (const [service, report] of states) {
    const said = serviceLine({
      service,
      device,
      state: report.state,
      ...(report.signIn === undefined ? {} : { signIn: report.signIn }),
    });
    lines.push(`  ${said.line}`);
    // The backend's own words, for the owner, beneath the remedy. Indented
    // because it is evidence for the sentence above it, not a second finding.
    if (said.detail !== undefined) lines.push(`    ${said.detail}`);
  }
  return lines;
}

/**
 * The line `byollm status` adds beneath a service, or nothing.
 *
 * Nothing in two cases, and they are different: a service that answered has
 * no remedy to offer, and a service nobody has probed has no finding at all.
 * Both print what `status` always printed, because inventing a sentence from
 * an absence is how "not asked" becomes "cannot answer".
 */
export function authNote(input: {
  readonly service: string;
  readonly device: string;
  readonly report: ServiceReport | undefined;
}): ServiceLine | undefined {
  const { report } = input;
  if (report === undefined) return undefined;
  if (report.state.kind === "answers") return undefined;
  if (report.state.kind === "unknown") return undefined;
  return serviceLine({
    service: input.service,
    device: input.device,
    state: report.state,
    ...(report.signIn === undefined ? {} : { signIn: report.signIn }),
  });
}
