import {
  ensureLocalServer,
  isLoopback,
  startability,
  startableAt,
} from "./local-server.js";
import { guardApplies, memoryGate } from "./memory-gate.js";
import type { MemoryPressure, MemoryReading } from "./memory.js";
import type { ServiceReport } from "./service-line.js";
import { knownModelsFor } from "./known-models.js";
import { outcomeForSite } from "./site-outcome.js";
import {
  type Succession,
  RETIREMENT_WINDOW_MS,
  walkSuccession,
  ENVELOPE_MAX_AGE_MS,
  keyId,
  open,
  publicIdentityOf,
  seal,
  payloadTextLength,
  sizeClassFloor,
  fingerprint,
  verifyPublicIdentity,
  type ClaimedStub,
  type JobPayload,
  type PublicIdentity,
  type SealedEnvelope,
  type StoredKeys,
  REFUSAL_MESSAGES,
  matchAudience,
  type Capability,
  type PausedService,
  type ClaimedJob,
  type RunMetadata,
  /* A VALUE, not only a type — B304. `satisfies SealedOutcome` at the seal
     read like a guarantee and checked nothing: TypeScript excess-property-
     checks a fresh literal, and `ran` arrives as a variable from another
     method whose return type is inferred. Chosen per kind since 0.1.5. */
  SealedOutcomeFor,
  ToolsPayload,
  toolsConsentRefusal,
  toolsRefusalText,
  ToolCall,
  type ToolOutcomes,
  ImagePayload,
  VisionPayload,
  visionImages,
  type BlobRef,
  type ImageJobOutcome,
  type BackendId,
  type JobOutcome,
  CLOCK_ATTRIBUTION_MS,
  CLOCK_SKEW_WARN_MS,
  GRANT_MAX_AGE_MS,
  RESERVED_PURPOSE,
  type GrantRefusal,
  type SignedGrant,
  verifyGrant,
} from "@byollm/protocol";
import {
  createBackend,
  stopReasonOf,
  type Backend,
  type BackendResult,
} from "./backends/index.js";
import { SpentGrants } from "./spent-grants.js";
import type { BudgetRefusal, Budgets } from "./budgets.js";
import { ClientError, type ProtocolClient } from "./client.js";
import { composePrompt, visionTurns } from "./compose.js";
import {
  IMAGE_PROBE_REUSE_MS,
  imageBudgetRefusal,
  imageProbeKey,
  memoryImageProbeStore,
  openInputImages,
  probeImages,
  probeOutputCap,
  probeVision,
  storeOutputImages,
  type BlobTransport,
  type ImageProbe,
  type ImageProbeStore,
} from "./images.js";
import type { LoadedConfig, ResolvedRoute } from "./config.js";
import { writeHealth } from "./health.js";
import { writeHeartbeat } from "./heartbeat.js";
import type { IngressLog } from "./ingress.js";
import { estimateCents, type SpendLedger } from "./spend.js";
import { runToolLoop, type ToolLoopRun } from "./tool-loop.js";
import { clientToolTransport } from "./tool-transport.js";
import { probeTools, type ToolsProbe } from "./tools-probe.js";
import { isAfter014, predatesMessage } from "./upstream-predates.js";
import { pausedOf } from "./paused.js";

/** What the daemon is currently doing, for `byollm status`. */
export interface RunnerStatus {
  readonly origin: string;
  readonly owner: string;
  readonly runnerId: string;
  readonly revoked: boolean;
  readonly activeJobs: number;
  readonly capabilities: readonly Capability[];
  /** Set when the last server contact failed — one of the four truths. */
  readonly lastError?: string;
  readonly completed: number;
  readonly refused: number;
}

export interface RunnerOptions {
  readonly client: ProtocolClient;
  readonly runnerId: string;
  readonly owner: string;
  readonly daemonVersion: string;
  readonly loaded: LoadedConfig;
  /**
   * The control plane's grant-signing key, pinned at pairing — Amendment J.
   *
   * **This field decides which of two regimes the device is in**, and it is
   * the only thing that does.
   *
   * Present: a relayed route with a control plane. Every claimed job must
   * carry a grant that verifies against this key, including the owner's own —
   * a job with no grant is refused rather than admitted by default.
   *
   * Absent: direct mode. There is no control plane to author anything, so
   * there is no way for a device to learn that a stranger may use it, and
   * the owner's own work is the only work that runs (ruled 2026-08-26). A
   * `team` offer on such a device narrows to `private`, loudly, because a
   * scope that admits nobody should not print as though it admits somebody.
   */
  readonly controlPlanePublic?: string | undefined;
  /**
   * Where already-admitted grant ids live across a restart.
   *
   * Optional, and memory-only without it: that is direct mode, where there is
   * no control plane and nothing to replay, and it is what the tests that do
   * not care about persistence get.
   */
  readonly spentGrants?: SpentGrants;
  /**
   * Called when what a service can do changes mid-run — S2, 2026-09-04.
   *
   * The daemon probes; `byollm status` reports; they are different processes
   * and a file is the only thing between them. It was written once at start,
   * so a service that went out of quota an hour later was invisible to every
   * surface except the daemon's own stderr.
   *
   * A callback rather than a path because this class writes no files of its
   * own except the health note, and the CLI already owns where these live.
   */
  readonly onServiceStates?: (
    states: ReadonlyMap<string, ServiceReport>,
  ) => Promise<void>;
  readonly budgets: Budgets;
  /** Tracks money spent on other people's work, for metered backends. */
  readonly spend: SpendLedger;
  readonly ingress: IngressLog;
  /**
   * How this daemon opens work sealed to it, and what it checks it against.
   *
   * `sitePinned` is the identity taken at pairing (byollm_009 §5). Verifying
   * against it — rather than against anything the envelope claims — is what
   * makes a relay unable to substitute work: it can produce an envelope this
   * machine can open, but not one signed by the site.
   */
  readonly identity?: {
    keys(): Promise<StoredKeys>;
    /**
     * Every site this machine is paired with, keyed by the site's identity
     * key id — cloud_009 §5.
     *
     * The same id `stub.site` carries (Amendment A §A.3), so resolving a
     * job's site is a map read rather than a join against a second
     * namespace.
     *
     * The set the *upstream* says this pairing covers, refreshed on every
     * heartbeat (cloud_009 §5). `sitePinned` is gone: one pairing covers an
     * upstream rather than a site, and two answers to "which key opens this"
     * is this project's most repeated bug.
     */
    readonly sites: ReadonlyMap<string, PublicIdentity>;
    /**
     * Every site this machine has ever *approved*, with the key it was
     * approved under — including sites whose consent has since ended.
     *
     * The pinning half that the site set alone cannot carry. `sites` follows
     * consent, so a site that leaves it is gone; if that were the only
     * record, an upstream could drop an id and re-offer it under a key of
     * its own choosing and the daemon would read it as somebody new. This map
     * only grows, so the second offer is compared against the first.
     */
    readonly known?: ReadonlyMap<string, PublicIdentity>;
  };
  /** Heartbeat cadence before jitter. */
  readonly heartbeatMs?: number;
  /**
   * Where to record how the upstream conversation is going.
   *
   * Optional because a test or an embedder driving the loop by hand has no
   * `~/.byollm` to write into, and a diagnostic that requires one would make
   * the daemon harder to run than it needs to be.
   */
  readonly healthPath?: string;
  /**
   * Where to write the per-beat liveness record — B202.
   *
   * Separate from {@link RunnerOptions.healthPath} because the two have
   * different cadences and different jobs: health persists on CHANGE and must
   * survive for an owner to read hours later; this is rewritten every beat and
   * means only "a daemon was alive at this instant".
   */
  readonly heartbeatPath?: string;
  /**
   * Which Node and program this daemon is, written into every beat — #11052.
   * Only the long-running daemon passes it, beside `heartbeatPath`.
   */
  readonly heartbeatFrom?: {
    readonly execPath: string;
    readonly scriptPath: string;
    readonly node: string;
  };
  readonly now?: () => number;
  /** Notified on every state change, so the CLI can render progress. */
  readonly onEvent?: (event: RunnerEvent) => void;
  /** Injectable backend factory, so tests need no real model server. */
  readonly backendFactory?: (route: ResolvedRoute) => Backend;
  /**
   * Start a local model server — B050. Absent means never start one.
   *
   * Injected rather than imported, and ABSENT BY DEFAULT, because this
   * spawns a process on somebody's machine. Every short-lived command that
   * builds a Runner — `connect`, `services`, `status` — would otherwise be
   * able to start a model server as a side effect of asking a question. Only
   * the daemon that runs jobs passes one.
   */
  readonly spawnServer?: (command: readonly string[]) => void;

  /**
   * How this machine's memory is read — B080, injected for the reason the
   * clock is.
   *
   * A guard that reads the host inside its own tests is a guard whose tests
   * pass or fail with whatever else is running, and the readings that matter
   * here (2 GB free, pressure critical) are ones you cannot arrange on a
   * developer's laptop on purpose.
   *
   * **Absent means the guard is not active**, the same shape as
   * `spawnServer`: `connect`, `services` and `status` build runners to ask
   * questions, and none of them should be spawning `vm_stat`. The daemon that
   * runs jobs passes one, and `byollm status` says out loud when nothing does
   * — an absent guard that stays quiet is indistinguishable from one that is
   * passing everything.
   */
  /**
   * Whether a binary is on PATH — injected for the same reason the clock is.
   *
   * `isStartable` already took this seam and the Runner never passed one, so
   * the advertising decision consulted the real machine. That made a test of
   * the memory guard's ORDERING pass on a laptop with `ollama` installed and
   * fail on CI, which had none: the route was not startable there, the job
   * never dispatched, and the failure named a timeout rather than the
   * missing binary.
   *
   * A test that reads the host is a test whose verdict depends on the host.
   * Absent still means the real lookup, so production is unchanged.
   */
  readonly onPath?: (binary: string) => Promise<boolean>;

  /**
   * How a tool call waits between polls — byollm_012 §5.3.
   *
   * A real sleep by default. A test passes one that moves its clock, so that
   * a sixty-second `TOOL_CALL_TIMEOUT` is exercised without sixty seconds.
   */
  readonly toolWait?: (ms: number) => Promise<void>;

  /**
   * Where the image probes' verdicts are kept — byollm_021 §5. In memory when
   * absent; the CLI passes the file, so the daemon, `start` and `services`
   * share one paid probe.
   */
  readonly imageProbes?: ImageProbeStore;
  /**
   * When the image probes may run. `when-due` (the default): when no verdict
   * younger than 24 hours is held. `never`: report what is held and spend
   * nothing — `byollm services`. `now`: ask again — `byollm services
   * --probe-images`.
   */
  readonly probeImages?: "when-due" | "never" | "now";

  readonly readMemory?: () => Promise<{
    readonly memory: MemoryReading;
    readonly pressure: MemoryPressure;
  }>;
}

/**
 * Every reason a device turns a grant away.
 *
 * `verifyGrant`'s own refusals, plus the ones only a device can make: a
 * document that is genuine and about something else. Named once because it
 * was spelled twice — the event union and the method that fires it — and two
 * copies of a union drift the first time one gains a member, silently, since
 * the wider one still assigns to nothing.
 */
export type GrantRefusalCause =
  | GrantRefusal
  | "replayed"
  | "absent"
  | "wrong-user"
  | "wrong-site"
  | "wrong-kind"
  | "wrong-purpose";

export type RunnerEvent =
  | { readonly type: "heartbeat"; readonly capabilities: number }
  /** A disclosure went stale; the user has something to read — finding 48. */
  | { readonly type: "awaiting-consent"; readonly sites: readonly string[] }
  | { readonly type: "consent-resumed" }
  /**
   * The hub named a version this machine should move to — B053.
   *
   * An event rather than an action taken here: whether this daemon updates
   * itself is the owner's setting and the supervisor's business, and the
   * runner's job is to say what it heard. A runner that reinstalled its own
   * package would be a runner that could not be tested without one.
   */
  | { readonly type: "update-offered"; readonly version: string }
  /** A local model server was found down and started — B050. */
  | { readonly type: "local-server"; readonly detail: string }
  /** A pinned site's encryption key moved under its identity — refused. */
  | { readonly type: "site-key-changed"; readonly site: string }
  /**
   * The first job from a site this machine has never served — Amendment K.
   *
   * Loud because site policy moved to the control plane, and a change made
   * in an account should still be visible at the hardware that acts on it.
   * Fired at admission rather than after the run: a notice that followed the
   * first job would be a receipt, and the first job is the one worth warning
   * about.
   */
  | {
      readonly type: "now-serving";
      readonly site: string;
      readonly fingerprint: string;
      /**
       * The first `llm.tools` job from this site — byollm_012 §6: the line
       * gains "with its tools". Said again the first time a site already
       * served asks with its tools, because that is new too.
       */
      readonly withTools?: boolean;
    }
  /**
   * The upstream refused a heartbeat that advertised a kind newer than it,
   * and took the same heartbeat without — guard (b), byollm_021 §R2.
   *
   * Said once a session. The kinds stay off the advertisement to this
   * upstream for the rest of it, and everything else keeps running.
   */
  | {
      readonly type: "upstream-predates-kinds";
      readonly upstream: string;
      readonly kinds: readonly string[];
      readonly services: readonly string[];
      readonly message: string;
    }
  /**
   * The upstream refused a heartbeat that told it about a paused service,
   * and took the same heartbeat without — guard (c), #10825.
   *
   * Said once a session. Only the owner's view of the pause is lost: the
   * service is withdrawn from the advertisement either way, and everything
   * else keeps running.
   */
  | {
      readonly type: "upstream-predates-paused";
      readonly upstream: string;
      readonly services: readonly string[];
    }
  /**
   * A site this machine has never approved arrived on the heartbeat. Nothing
   * is served for it until somebody at this keyboard says so — V1-1.
   */
  /**
   * A service said it is not signed in, so it is no longer advertised.
   *
   * Loud because the failure it replaces was silent: the health check runs
   * `--version`, which needs no credentials, so a signed-out CLI reported
   * healthy and every job failed. One notice, on the first job that proves it.
   */
  | {
      readonly type: "service-not-signed-in";
      readonly service: string;
      readonly detail: string;
    }
  /**
   * A service is out of quota, so it is no longer advertised — 019 §3.2.
   *
   * Its own event rather than a variant of the one above, because the two
   * sentences a surface writes from them are opposite: one names something to
   * go and do, and this one names a time to come back. A notice telling
   * somebody to sign in when their account is simply busy is the
   * remedy-must-match-the-cause failure in a new place.
   *
   * No detail field. The CLI's own words are on the service line, where the
   * owner reads them; an event carries only what a surface needs to say that
   * something changed and when it changes back.
   */
  /**
   * A withdrawn service answered again, so it is being advertised — T2-S1.
   *
   * The counterpart to `service-not-signed-in`, and the reason that one is
   * not the end of the story: somebody was told to go and sign in, and this
   * is the daemon noticing that they did.
   */
  | {
      readonly type: "service-signed-in";
      readonly service: string;
    }
  /**
   * A service's model did not answer, so it is no longer advertised —
   * #11174 part 5 B.
   *
   * Its own event rather than `service-not-signed-in`, because that one tells
   * somebody to go and sign in, and this account is signed in: the model was
   * refused, or the check did not answer for another reason. It is withdrawn
   * so a Default steps down a level, and checked again each minute.
   */
  | {
      readonly type: "service-not-answering";
      readonly service: string;
      readonly model: string;
      readonly detail: string;
    }
  /** And the other half: its check answered, so it is offered again. */
  | {
      readonly type: "service-answering";
      readonly service: string;
    }
  | {
      readonly type: "service-out-of-quota";
      readonly service: string;
      /** Epoch ms, when the CLI said so. */
      readonly until?: number | undefined;
    }
  /**
   * A grant arrived and was not honoured — Amendment J.
   *
   * Loud, because the consequence is a job that did not run and the cause is
   * invisible from the outside: somebody whose teammate's work stopped
   * landing has no other way to learn that the document saying it could was
   * refused, or which of the checks refused it.
   */
  /**
   * This device's clock disagrees with its control plane enough to matter.
   *
   * Ahead or behind, signed as the device sees it. A warning rather than a
   * refusal: everything still works at this point, which is exactly why it is
   * worth saying — past {@link GRANT_MAX_AGE_MS} of drift the same fact
   * arrives as every relayed job failing.
   */
  | { readonly type: "clock-skew"; readonly skewMs: number }
  /** And when it comes back, so a fixed clock stops looking broken. */
  | { readonly type: "clock-recovered"; readonly skewMs: number }
  | {
      readonly type: "grant-refused";
      readonly refusal: GrantRefusalCause;
      readonly jobId: string;
    }
  /**
   * A site proved continuity from a key this machine already approved, and the
   * approval moved with it — byollm_009 Amendment C.
   *
   * Loud by design (C.5, ruling 3). Rotation is automatic because requiring a
   * second ceremony would train people to approve keys they cannot check, and
   * the price of automatic is that it is never silent: a rotation that
   * produced no line anywhere would make "your machine only serves keys you
   * approved" quietly untrue.
   */
  | {
      readonly type: "site-rotated";
      readonly site: string;
      readonly from: string;
      readonly fromFingerprint: string;
      readonly fingerprint: string;
      /** Every key id passed through, oldest first. */
      readonly path: readonly string[];
    }
  /** A site the upstream offered whose own account of itself did not add up. */
  | {
      readonly type: "site-refused";
      readonly site: string;
      readonly reason: string;
    }
  | { readonly type: "claimed"; readonly jobId: string; readonly kind: string }
  | {
      readonly type: "refused";
      readonly jobId: string;
      readonly reason: string;
    }
  | {
      readonly type: "finished";
      readonly jobId: string;
      readonly outcome: string;
      readonly durationMs: number;
    }
  /**
   * Every slot is held, so nothing new can be claimed — B196.
   *
   * Edge-triggered, like `serving-nothing` above: a poll runs every few
   * seconds and a device that is legitimately busy would otherwise print a
   * line each time.
   *
   * **The silence was the defect.** `#poll` returned here without a claim
   * call, a log line, an event or an error, so a device that had stopped
   * taking work looked identical to one with nothing to do — paired,
   * heartbeating, online on Your Devices. Todd watched `byollm status` hold at
   * ten prompts while two more jobs sat queued, and nothing anywhere said why.
   *
   * It carries both numbers because "2 of 2" and "2 of 8" are different
   * situations, and the second is not one a default install can reach.
   */
  | {
      readonly type: "no-free-slot";
      readonly active: number;
      readonly concurrency: number;
    }
  /** A slot came back, so claiming resumes — the other edge of the above. */
  | { readonly type: "free-slot-again"; readonly free: number }
  | { readonly type: "revoked" }
  /**
   * Nothing is consented for this machine right now — V1-2. Not revocation:
   * the pairing stands, the pins stand, and the loop keeps beating.
   */
  | { readonly type: "serving-nothing" }
  | { readonly type: "error"; readonly message: string };

/**
 * How often a withdrawn service is asked whether it can answer again — T2-S1.
 *
 * A failed canary costs nothing: a signed-out CLI fails before it reaches a
 * model. What it does cost is a process spawn, so this is a minute rather
 * than every heartbeat — short enough that somebody who has just signed in
 * does not conclude the remedy failed, long enough not to fork a child every
 * ten seconds forever on a machine whose owner is asleep.
 */
/**
 * How many times a job may fail to hand over its payload before this device
 * treats it as gone — B038, corrected.
 *
 * One was too few: a site slower than the relay's sealing window produces a
 * 404 for a job that is alive, and refusing on the first made a transient
 * failure permanent. Unbounded was the original bug. Three gives a slow site
 * several fresh sealing windows — each attempt costs a lease lapse, so this
 * is minutes of patience, not milliseconds — and still ends a poison job.
 */
const FETCH_ATTEMPTS_BEFORE_GONE = 3;

/** How long a give-up is remembered. Past this the job cannot be offered. */
const GAVE_UP_TTL_MS = 10 * 60_000;

/**
 * The backstop that does not have to be clever — B041.
 *
 * {@link FETCH_ATTEMPTS_BEFORE_GONE} ends one poison loop: a job whose
 * payload never arrives. It is the right fix for that failure and it is
 * scoped to it, and the loop it closed was found the way these are always
 * found — by watching one happen.
 *
 * Every other way a job can fail on the way to a result has the same shape.
 * A payload that opens but does not verify, a route that throws, a backend
 * that dies on one particular prompt, an ingress write that cannot land: the
 * daemon does not report a result, the lease lapses, the hub offers the job
 * again, and this device takes it again forever. **Each of those wants its
 * own remedy and none of them should need one for the loop to end.**
 *
 * So this counts attempts on a job id ACROSS CLAIMS and refuses after
 * {@link MAX_JOB_ATTEMPTS}, regardless of why. It is deliberately the
 * dumbest possible rule: a classifier that has to be right about every
 * failure mode is a classifier that will be wrong about the next one, and
 * the next one is the one that loops.
 */
const MAX_JOB_ATTEMPTS = 3;

/**
 * How long the same job id waits between attempts on this device.
 *
 * Not a timer, and deliberately not: a job arriving inside its own backoff
 * is simply not worked, and the lease lapses exactly as it does for a fetch
 * give-up. The hub re-offers when the lease expires, so the LEASE is the
 * spacing mechanism and this is only the floor under it. That is the same
 * "do nothing and let it lapse" the fetch path settled on, and it asks for
 * no reason code that would be untrue on the wire — `release` has
 * `shutdown`, `pause`, `revoked`, `backend-down` and `refused`, and none of
 * them means "not yet, offer it later".
 */
const ATTEMPT_BACKOFF_MS = 30_000;

/** How long an attempt record is kept — same reasoning as the give-up TTL. */
const ATTEMPT_TTL_MS = 10 * 60_000;

/**
 * Why another person's `unbounded` job is refused — #5738.
 *
 * Words, not a number: the bucket's floor and ceiling are both `Infinity`, and
 * a refusal reading "this one is Infinity" names a size nobody measured and a
 * limit no owner can raise to meet.
 */
export const UNBOUNDED_COMMUNITY_REFUSAL =
  "this job is streamed, so it has no size until it ends — community jobs " +
  "of that kind are not accepted yet, at any payload limit";

/**
 * A job id is only unique WITHIN a site — B041, found by an existing test.
 *
 * Two sites can each have a `job_1`, and `two-sites.test.ts` claims exactly
 * that pair in one response, on purpose. Per-job bookkeeping keyed on the id
 * alone therefore merges two unrelated jobs: one site's failures are counted
 * against the other's work, and the second site's job is refused for a loop
 * it had no part in.
 *
 * `#gaveUpFetching` had this too, and it is shipped. Narrow — it needs two
 * sites using the same id inside ten minutes — but the failure is a job
 * refused for somebody else's reason, which is the kind that is very hard to
 * read from the outside.
 */
function jobKey(job: { id: string; site?: string }): string {
  return `${job.site ?? "direct"}:${job.id}`;
}

const AUTH_RECHECK_MS = 60_000;

/**
 * How often a drain checks whether the running work has finished.
 *
 * Short enough that an idle machine updates promptly, long enough that a
 * drain is not a spin loop. Nothing here is waiting on a person.
 */
const DRAIN_POLL_MS = 250;

/** The wait a drain uses, injectable so a test does not spend real seconds. */
const pause = (ms: number): Promise<void> =>
  new Promise((wake) => setTimeout(wake, ms));

/**
 * How long to wait before looking again for a service that ISN'T there — B198.
 *
 * **Not a cadence.** Todd amended this row away from the every-15-minutes
 * shape he first proposed: *"do we even need that if we just try the jobs and
 * assume they are online until we hit an error and know they are not?"* So on
 * a machine where every configured service is advertised, the probe runs at
 * start and then never again on a clock — the steady state costs nothing,
 * which is where the ~17,000 spawns a day were.
 *
 * This interval governs the one case that assumption cannot cover. A service
 * that is NOT advertised is sent no jobs, so no job of its can fail, so the
 * failure-invalidation this row leans on can never fire for it: the owner
 * installs the missing CLI and, with no clock at all, nothing ever looks
 * again. A degraded machine pays a slow clock; a healthy one pays nothing.
 *
 * Deliberately NOT related to {@link DEFAULT_HEARTBEAT_MS}. They answer
 * different questions: the heartbeat is how often this device asks for work,
 * and that IS job latency, so it stays in seconds.
 */
const DETECT_INTERVAL_MS = 15 * 60_000;

const DEFAULT_HEARTBEAT_MS = 10_000;

/**
 * How long to wait after an unproductive tick — B212, Todd's ladder, ruled
 * 09-15.
 *
 * **The flat cadence WAS the product's perceived slowness.** Every chat
 * message is a job, and every job waited up to a full interval for pickup, so
 * a conversation paid ~10s per turn on an idle fleet before a model saw a
 * word of it.
 *
 * Stepped rather than exponential, and expressed as FRACTIONS of the
 * configured heartbeat rather than as seconds: at the default 10s these are
 * Todd's 0/1/2/4/6/8/10, and a deployment that configures a different cadence
 * gets the same shape instead of a ladder that climbs past its own ceiling.
 * A productive tick drops straight back to the first rung.
 */
/**
 * How long to wait before the next poll — B212.
 *
 * **The ceiling keeps the multiplicative jitter it always had**, and that is
 * not a detail: ±15% of 10s is ±1.5s of fleet desynchronisation, and the whole
 * reason it exists is that idle daemons must not synchronise into a herd
 * against one server. Replacing it with the ladder's small additive jitter
 * would shrink that to ±0.35s and quietly undo a protection nobody asked to
 * remove — the ruling says so in its own third note.
 *
 * Below the ceiling the additive jitter is the right shape instead: at a
 * 1-second rung, ±15% is ±150ms, a tie-break tight enough that the device with
 * the faster clock wins every follow-up. Additive keeps B194's "ties are luck,
 * not speed" property where the polling is fastest.
 *
 * A module function rather than a method, and `random` injected, because a
 * private method cannot be driven — and the first version's ceiling case
 * asserted a relationship between two CONSTANTS, which stayed green when the
 * ceiling branch was deleted entirely.
 */
/**
 * Which rung the next sleep uses — B212's transition rule.
 *
 * Took work: back to the first rung, because the device that just claimed is
 * the one a follow-up is most likely for. That is the conversation
 * stickiness the ruling is after — one device and one model for a chat, which
 * also softens B197's mixed-model surprise. Took none: climb one, to the
 * ceiling and no further.
 *
 * A function rather than a line inside the loop because it is the rule, and a
 * rule inside a `while` that only real time can drive is a rule nothing
 * checks — replacing it with `step = 0` left every case green.
 */
export function nextRung(step: number, claimed: number): number {
  return claimed > 0 ? 0 : Math.min(step + 1, POLL_LADDER.length - 1);
}

export function pollDelay(
  step: number,
  heartbeatMs: number,
  random: () => number = Math.random,
): number {
  const rung = POLL_LADDER[step] ?? 1;
  const base = heartbeatMs * rung;
  if (rung === 1) return base * (0.85 + random() * 0.3);
  return base + POLL_JITTER_MS.min + random() * POLL_JITTER_MS.span;
}

export const POLL_LADDER = [0, 0.1, 0.2, 0.4, 0.6, 0.8, 1] as const;

/**
 * Jitter below the ceiling: additive, small, and on EVERY rung.
 *
 * B194's property is that two devices racing for the same job tie by luck
 * rather than by clock speed. A ladder without this turns the fast end into a
 * speed contest — the device that polled 20ms sooner wins every follow-up —
 * which is the thing B194 declined to build a picker for.
 */
export const POLL_JITTER_MS = { min: 200, span: 300 } as const;

/**
 * Whether two accounts of a site are the same key material.
 *
 * All three fields, not the encryption key alone: the identity is what a
 * fingerprint is taken of, the encryption key is what work is sealed to, and
 * the signature is what ties them together. A comparison that skipped any of
 * them would call two different keys the same.
 */
function sameKey(a: PublicIdentity, b: PublicIdentity): boolean {
  return (
    a.identity === b.identity &&
    a.encryption === b.encryption &&
    a.encryptionSig === b.encryptionSig
  );
}

/**
 * The daemon's loop: heartbeat, claim, execute, report.
 *
 * Everything that makes the daemon a *trust anchor* rather than a worker
 * happens in {@link Runner.admit} and {@link Runner.runJob} — the local
 * audience check, the budget check, and the ingress write that precedes
 * execution. The loop itself is deliberately dull.
 */
/**
 * What a job produced, and how — B064 step 4.
 *
 * `runJob` returned only the outcome, so everything {@link RunMetadata}
 * needs had to be reconstructed at the seal from whatever the caller still
 * had in scope. What it did not have was the duration, which was therefore
 * written as `0` on every result any site has ever received.
 *
 * `ran` is absent when no backend ran at all — a job with no route on this
 * device. That is not the same as a job that ran and failed, which HAS
 * metadata: a model, a class, and a real duration.
 */
export interface RanJob {
  /** An `llm.image` job's carries the output references (byollm_021 §1). */
  readonly outcome: JobOutcome | ImageJobOutcome;
  /** With `toolCalls` and `toolOutcomes` on an `llm.tools` job (§3). */
  readonly ran?: RunMetadata | ToolsRan;
}

/** `ran` for an `llm.tools` job: how many calls, and how each ended. */
type ToolsRan = RunMetadata & {
  readonly toolCalls: number;
  readonly toolOutcomes: ToolOutcomes;
};

/** A tool job that made no calls — the honest zero, not an absent count. */
const NO_TOOL_CALLS = Object.freeze({
  toolCalls: 0,
  toolOutcomes: Object.freeze({
    answered: 0,
    errored: 0,
    timedOut: 0,
    refused: 0,
  }),
});

export class Runner {
  readonly #options: RunnerOptions;
  readonly #backends = new Map<string, Backend>();
  /**
   * Jobs in flight, by job id → the grant and how to stop it.
   *
   * **Keyed by lease id, not by job id** — V1-3. A job id is chosen by its
   * site, so a daemon serving two sites can hold two different jobs called
   * `job_1`; keyed by id, the second overwrote the first, and the first lost
   * the `AbortController` that could stop it and the lease id that could
   * release it. Its lease then lapsed mid-run, the upstream offered the work
   * to somebody else, and the same prompt ran twice on somebody's machine.
   *
   * The lease id is the unique grant (byollm_009 §4.2, `Lease.id`), which is
   * also why every lease-scoped call names it: a release that names only the
   * job releases whatever lease exists when it arrives, which for a replayed
   * request is not the one this daemon meant.
   */
  readonly #active = new Map<
    string,
    { controller: AbortController; jobId: string; site: string | undefined }
  >();

  /**
   * Grants abandoned because their site's consent ended mid-run — V1-7.
   *
   * Held rather than acted on immediately: the backend call is already being
   * aborted, and what happens next belongs where the job finishes, once.
   */
  readonly #abandoned = new Set<string>();
  readonly #now: () => number;
  #capabilities: Capability[] = [];
  /**
   * The last probe, reused by the polling loop — B198.
   *
   * `undefined` means "ask again", which is both the initial state and what
   * invalidation produces.
   */
  #probed: { at: number; capabilities: Capability[] } | undefined;
  #revoked = false;
  #awaitingConsent = "";
  #servingNothing = false;
  /** Whether the last poll found every slot held — B196, edge-triggered. */
  #noFreeSlot = false;
  #stopped = false;
  #consecutiveFailures = 0;
  /**
   * Services that answered "not signed in" — withdrawn until proven otherwise.
   *
   * In memory rather than on disk: a restart re-runs the start-up canary,
   * which is a better answer than a remembered verdict about credentials that
   * may since have been fixed. Nothing here should outlive the process that
   * observed it.
   */
  /**
   * The sleep a completing job can end early — B212.
   *
   * Held rather than passed because the waker is a job's `finally`, which is
   * nowhere near the loop. `undefined` while nothing is sleeping, so a wake
   * that arrives mid-tick is a no-op rather than an abort saved up for the
   * next sleep — the next poll is already imminent.
   */
  #wake: AbortController | undefined;

  readonly #unauthenticated = new Set<string>();
  /**
   * Services whose model did not answer, and since when — #11174 part 5 B.
   *
   * Apart from `#unauthenticated` because the sentence is different — this
   * account is signed in — and apart from `#blocked` because the recovery is
   * different: a blocked service waits for a clock and goes in the
   * heartbeat's `paused` list, which makes its family wait (#11174 line
   * 7 iv). A service here has to be absent, so a Default steps down. It is
   * asked again on the same minute a signed-out one is.
   */
  readonly #unanswered = new Map<string, number>();
  /**
   * Services out of quota, and when each expects to be back — 019 §3.2.
   *
   * Kept apart from `#unauthenticated` because the two states recover
   * differently, and folding them would make one of them wrong. A signed-out
   * service waits for a person and stays withdrawn until a probe says
   * otherwise. A blocked one waits for a clock, and must come back **without
   * anybody doing anything** — which is the whole promise of classifying it
   * separately.
   */
  readonly #blocked = new Map<string, number | undefined>();
  /**
   * The blocked services' own reports, kept so a rebuild can restore them.
   *
   * `serviceStates` is rebuilt from scratch on every detection pass and a
   * blocked service never reaches the probe that would fill its entry, so
   * without this the state survives one pass and disappears — and `byollm
   * status`, which is a different process reading the file, could never say a
   * service was blocked.
   */
  readonly #blockedReport = new Map<string, ServiceReport>();
  /** Signed-out services' reports, kept for the same reason blocked ones are. */
  readonly #withdrawnReport = new Map<string, ServiceReport>();
  /** Earliest moment each withdrawn service may be asked again — T2-S1. */
  readonly #authRecheckAt = new Map<string, number>();
  /**
   * Jobs whose payload this device could not fetch, and how often.
   *
   * Bounded by pruning on use: an entry only matters while the job it names
   * could still be offered again, and a daemon that met one bad job a year
   * ago should not still be carrying it.
   */
  readonly #gaveUpFetching = new Map<
    string,
    { attempts: number; at: number }
  >();

  /**
   * How many times this device has begun each job id — B041.
   *
   * Separate from {@link #gaveUpFetching} rather than folded into it,
   * because they answer different questions and merging them would blunt
   * both: that one counts a specific, diagnosable failure and reports it by
   * name, this one counts attempts and refuses to care why. Pruned on use,
   * like its neighbour, so it cannot become the leak this project has
   * already fixed once.
   */
  readonly #attempts = new Map<string, { attempts: number; at: number }>();
  /** What was last handed to the writer, so an unchanged pass writes nothing. */
  #lastWritten: string | undefined;

  /**
   * The key grants are checked against — from the pairing, or adopted later.
   *
   * Mutable because a re-pair happens in another process and must reach this
   * loop without a restart; see {@link Runner.adoptControlPlaneKey}.
   */
  #controlPlanePublic: string | undefined;
  /**
   * Grant ids this device has already acted on, with when they stop mattering.
   *
   * **Replay.** A grant is a bearer document for one unit
   * of work, and one that could be presented twice would let a relay run a
   * job again after the owner's membership ended — inside the signature's own
   * window, with every check passing.
   *
   * Keyed by grant id rather than job id, which is the distinction Amendment
   * J's pushback established: a claim that times out is re-claimed and gets a
   * *fresh* grant, so binding single-use to the job would refuse the retry
   * this device asked for.
   *
   * In memory, and bounded by {@link GRANT_MAX_AGE_MS} rather than by size. A
   * restart forgets it, which is honest and not a hole: an entry can only
   * matter for as long as the grant naming it is still fresh, and a device
   * that has restarted since is past that window anyway.
   */
  /**
   * Grants already admitted — persistent when the CLI gives it a home.
   *
   * Was a bare `Map`, which emptied on every restart while the grants it was
   * guarding stayed fresh for two minutes. See {@link SpentGrants}.
   */
  readonly #spentGrants: SpentGrants;
  /** Whether the clock is currently past the warning threshold. */
  #clockWarned = false;
  #lastUpstreamError: string | undefined;
  #lastError: string | undefined;
  #completed = 0;
  #refused = 0;

  constructor(options: RunnerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    // Memory-only unless a caller gives it a file. A device with a control
    // plane gets one from the CLI; direct mode has no grants to replay.
    this.#spentGrants = options.spentGrants ?? new SpentGrants();
    // Seeded from the pairing this loop started with; a re-pair in another
    // process reaches it later through `adoptControlPlaneKey`.
    this.#controlPlanePublic = options.controlPlanePublic;
    // Copied, not aliased: the pairing's map is what was on disk, and this
    // one is what the upstream last said. Sharing them would let a heartbeat
    // rewrite a file nobody wrote.
    this.#sites = new Map(options.identity?.sites ?? []);
    /**
     * The pins this device already holds, checked on the way in.
     *
     * Seeded from both maps because `sites` follows what the upstream is
     * currently offering and `known` holds the ids whose consent has ended —
     * together they are every id this machine has ever pinned, which is what
     * the substitution check compares against.
     *
     * **Verified, not trusted**, and that is a check this constructor did not
     * used to make. `applyApprovals` made it, because approvals arrived
     * through the pairings file and "a file is not a smaller thing to verify
     * than a heartbeat". Amendment K deleted approvals; the file is still a
     * file, and the entries still arrive from it. Deleting the caller without
     * moving its check would have quietly removed the check with it.
     *
     * A row that fails is dropped rather than repaired: an id whose key does
     * not belong to it is a pin that would make every later comparison
     * compare against the wrong thing.
     */
    this.#known = new Map(
      [
        ...(options.identity?.known ?? []),
        ...(options.identity?.sites ?? []),
      ].filter(
        ([id, site]) =>
          verifyPublicIdentity(site) && keyId(site.identity) === id,
      ),
    );
  }

  /** The sites this daemon holds pins for, so the CLI can persist changes. */
  get sites(): ReadonlyMap<string, PublicIdentity> {
    return this.#sites;
  }

  /** Every site ever approved here, so the CLI can persist the tombstones. */
  get known(): ReadonlyMap<string, PublicIdentity> {
    return this.#known;
  }

  /**
   * Superseded ids still being served, and until when — Amendment C.
   *
   * Exposed for the same reason `known` is: what this machine is willing to
   * verify against is a thing a person should be able to read, and a window
   * nobody can see is a window nobody can check has closed.
   */
  get retiring(): ReadonlyMap<string, number> {
    return this.#retiring;
  }

  status(): RunnerStatus {
    return {
      origin: this.#options.client.origin,
      owner: this.#options.owner,
      runnerId: this.#options.runnerId,
      revoked: this.#revoked,
      activeJobs: this.#active.size,
      capabilities: [...this.#capabilities],
      ...(this.#lastError === undefined ? {} : { lastError: this.#lastError }),
      completed: this.#completed,
      refused: this.#refused,
    };
  }

  /**
   * Build the capability matrix: owner config intersected with what is
   * actually reachable and healthy right now
   * ({@link MUSTS.CAPABILITY_IS_DETECTED}).
   *
   * A configured route whose backend is down simply does not appear. The
   * daemon then receives no work for it, which is the correct outcome and one
   * the owner can see in `byollm status`.
   */
  /**
   * What the last probe learned about each service, for the owner's surfaces.
   *
   * Read by `byollm status`, by `byollm connect`'s report and by the daemon's
   * own output — one answer, three renderings, through `serviceLine`.
   */
  serviceStates = new Map<string, ServiceReport>();

  /**
   * Capabilities for a claim, from the cache when it is fresh — B198.
   *
   * Todd: *"Shouldn't we do that poll every 15 minutes or something and use
   * the stored value? If the device service times out we recover or send to a
   * different box while recovering."*
   *
   * **Two cadences that were one.** `health()` spawns `<cli> --version` per
   * configured CLI, and `#tick()` ran it before every claim — about 17,000
   * spawns a day. Measured in the box image at three CPU shares:
   *
   * | CPU | one tick's probes |
   * | --- | --- |
   * | unthrottled | ~20–29 ms |
   * | 500m, the box's limit | ~21–74 ms |
   * | **50m, the box's request** | **~1.9–2.2 s** |
   *
   * The box requests 50m and limits 500m, **so this is invisible on a quiet
   * node and eighty times worse on a contended one** — and because the probe
   * runs before the claim on the same tick, under contention it stretches the
   * claim cadence, which is queue latency.
   *
   * **Only the polling path caches.** `detectCapabilities` is untouched and
   * every human-facing caller still probes: `byollm start`'s canary, and the
   * `advertised` read a person triggers by asking. Somebody who asks is asking
   * *now*.
   *
   * **What keeps it honest is invalidation, not the interval.** A stale
   * advertisement discovers itself at job time — the job fails, the release
   * requeues it, another device claims — and {@link Runner.#forgetProbe} makes
   * that failure force a fresh probe. The failure is a better probe than the
   * probe.
   */
  async #capabilitiesForTick(): Promise<Capability[]> {
    const probed = this.#probed;
    if (probed !== undefined && !this.#recheckIsDue(probed)) {
      return probed.capabilities;
    }
    const capabilities = await this.detectCapabilities();
    this.#probed = { at: this.#now(), capabilities };
    return capabilities;
  }

  /**
   * Whether some service is waiting to be let back IN — B198's rider.
   *
   * `#forgetProbe()` has one caller: a failed job. That makes the cache safe
   * in exactly one direction.
   *
   * - **true -> false**, a service that was advertised and has stopped
   *   working: a job goes to it, the job fails, the probe is forgotten. Self
   *   correcting, and the row is right that the failure is the better probe.
   * - **false -> true**, a service that was NOT advertised and has started
   *   working: **nothing can trigger a re-probe, because an unadvertised
   *   service is sent no jobs, so no job of its can fail.**
   *
   * Two recoveries live inside {@link Runner.detectCapabilities} and so happen
   * only as often as the tick calls it: the signed-out recheck
   * ({@link AUTH_RECHECK_MS} — T2-S1's *"a remedy that cannot be completed is
   * worse than no remedy"*) and the quota-block release (019 §3.2,
   * *"advertised again with nobody lifting a finger"*). Caching the withdrawn
   * answer for fifteen minutes silently made both of those fifteen minutes
   * late; dropping the clock entirely, as B198's amendment proposes, makes
   * them never — the owner signs in and the daemon never looks again.
   *
   * So the cache covers the healthy path only, and a pending recovery keeps
   * its own clock. That is not a second cadence bolted on: it is the same rule
   * as the failure path, which is that the cache is reused only while nothing
   * is owed an answer. Cost is one probe per {@link AUTH_RECHECK_MS} rather
   * than per tick — still six times cheaper than before this row, and the
   * saving this row was for is untouched on a machine where nothing is
   * withdrawn, which is the machine it was measured on.
   */
  #recheckIsDue(probed: { at: number; capabilities: Capability[] }): boolean {
    if (this.#recoveryIsDue()) return true;

    /* Everything configured is advertised: assume it stays up, and let a real
       job's failure be what says otherwise. No clock at all — the amendment. */
    const advertised = new Set(probed.capabilities.map((c) => c.service));
    const missing = this.#options.loaded.routes.some(
      (route) => !advertised.has(route.service),
    );
    if (!missing) return false;

    /* Something configured is not being advertised, and no job can ever fail
       on a service nobody is sent to. This is the arm that lets an installed
       CLI be noticed without a restart. */
    return this.#now() - probed.at >= DETECT_INTERVAL_MS;
  }

  #recoveryIsDue(): boolean {
    const now = this.#now();
    for (const service of [
      ...this.#unauthenticated,
      ...this.#unanswered.keys(),
    ]) {
      if (now >= (this.#authRecheckAt.get(service) ?? 0)) return true;
    }
    for (const [service, until] of this.#blocked) {
      /* An open-ended block is released on the next detection pass by design
         (019 §3.2), so it is owed one now. */
      void service;
      if (until === undefined || now >= until) return true;
    }
    return false;
  }

  /**
   * Forget the probe, so the next tick asks again — B198's invalidation.
   *
   * The whole set rather than one service's entry. Per-service would be
   * tighter and the tightness buys nothing: a failure is rare, a re-probe is
   * one tick's worth of work, and **a cache that under-invalidates advertises
   * something that is not real** — which is the property this whole mechanism
   * is spending.
   */
  #forgetProbe(): void {
    this.#probed = undefined;
  }

  /**
   * Withdraw a service whose subscription is signed out, at start.
   *
   * Checked again on the minute, not on the first tick: a start that has
   * just heard "not signed in" learns nothing new ten seconds later.
   */
  #withdrawSignedOut(
    service: string,
    detail: string,
    remedy: { signIn?: string },
  ): void {
    this.serviceStates.set(service, {
      state: { kind: "signed-out", detail },
      ...remedy,
    });
    this.#unauthenticated.add(service);
    this.#authRecheckAt.set(service, this.#now() + AUTH_RECHECK_MS);
    this.#withdrawnReport.set(service, {
      state: { kind: "signed-out", detail },
      ...remedy,
    });
    this.#options.onEvent?.({
      type: "service-not-signed-in",
      service,
      detail,
    });
  }

  /**
   * Withdraw a service whose model did not answer — #11174 part 5 B.
   *
   * From a failed start check or from a job the CLI refused for its model.
   * Absent from the next capabilities, not in `paused`, and asked again with
   * the check call each minute ({@link AUTH_RECHECK_MS}), as a failed start
   * check always was. `since` is kept across repeats, so the owner reads how
   * long it has been, not when it last failed.
   */
  #withdrawUnanswered(
    service: string,
    model: string,
    detail: string,
    remedy: { signIn?: string } = {},
  ): ServiceReport {
    const since = this.#unanswered.get(service) ?? this.#now();
    this.#unanswered.set(service, since);
    this.#authRecheckAt.set(service, this.#now() + AUTH_RECHECK_MS);
    const report = this.#noteServiceState(service, {
      ...remedy,
      state: { kind: "not-answering", model, detail, since },
    });
    this.#withdrawnReport.set(service, report);
    this.#options.onEvent?.({
      type: "service-not-answering",
      service,
      model,
      detail,
    });
    return report;
  }

  async detectCapabilities(
    options: {
      /**
       * Also spend one real call per credentialed backend — ruled 2026-08-25.
       *
       * **Start and enablement only.** `#tick()` never passes this: a canary
       * on the polling loop would spend a subscription call every heartbeat,
       * which is a standing cost to answer a question whose answer changes
       * about once a month.
       *
       * The pairing is deliberate. This catches a signed-out backend before
       * any of somebody's work is refused; the `unauthorized` path catches
       * credentials that expire while the daemon runs, and costs nothing. Two
       * legs, and neither is a poll.
       */
      canary?: boolean;
    } = {},
  ): Promise<Capability[]> {
    /**
     * Why each service is or is not usable, kept rather than discarded.
     *
     * The canary already knew: it ran, it failed, the route was dropped. What
     * reached the person was "0 backends are healthy", which is true of a
     * machine with no CLI installed and of a machine whose subscription token
     * expired last week, and those want opposite actions. The check was never
     * the problem; throwing away its answer was.
     */
    this.serviceStates = new Map();
    const capabilities: Capability[] = [];

    /**
     * One probe per service — byollm_016.
     *
     * Detection used to run per route, so a service answering two kinds was
     * asked twice. That doubles the network cost of every heartbeat, and it
     * lets one service return two different answers about itself in the same
     * tick — a machine that is half-advertised for reasons nobody can
     * reconstruct. A service is one thing; it is asked once.
     *
     * The model check moves with it: in this shape the model belongs to the
     * service, so "does the server actually have it" is the same question for
     * every kind that service answers.
     */
    const probed = new Map<string, boolean>();
    /**
     * One start check for each subscription — #11174 part 5 B.
     *
     * Keyed by backend id, because that is what a subscription is on one
     * device: every `claude-cli` service runs the same `claude` binary with
     * the same `HOME`, so they share one sign-in, and the same for
     * `codex-cli`. The first service of each in the config is checked; the
     * others are trusted until a job fails on one.
     *
     * - `answered`: a check succeeded, so the rest are advertised unasked.
     * - `signed-out`: a check failed on a sign-in, so the rest are withdrawn
     *   unasked — one sign-in, one answer.
     * - absent: nothing has answered yet, so the next service is checked. A
     *   check that failed for another reason withdraws that service only.
     */
    const subscription = new Map<
      BackendId,
      | { readonly kind: "answered" }
      | { readonly kind: "signed-out"; readonly detail: string }
    >();
    /** Services lifted by a recheck in this pass: already asked, just now. */
    const recheckedNow = new Set<string>();

    for (const route of this.#options.loaded.routes) {
      // Withdrawn on an auth failure, before the backend is asked anything.
      // The probe would say healthy — `--version` needs no credentials — which
      // is the whole reason this set exists.
      if (
        this.#unauthenticated.has(route.service) ||
        this.#unanswered.has(route.service)
      ) {
        /*
         * Carried across the rebuild, like the block — tick-1 rider.
         *
         * `serviceStates` is emptied at the top of every pass and a withdrawn
         * service skips the probe that would fill its entry, so the
         * signed-out state was visible for exactly one heartbeat and then
         * erased. `status` would show the fault once and go quiet, about a
         * service still refusing every job — which is worse than never having
         * shown it, because the silence reads as recovery.
         */
        /**
         * And asked again, because the remedy has to work — T2-S1.
         *
         * The set had `add` and `has` and no `delete` anywhere. The skip was
         * unconditional, so the promise that a withdrawn service "stays
         * withdrawn until a probe says otherwise" described a probe that
         * could never run: the owner followed the sign-in remedy, signed in,
         * and the daemon kept the service withdrawn — and, after the last
         * change, kept saying so in `services.json` — until the process was
         * restarted. **A remedy that cannot be completed is worse than no
         * remedy**, because it sends somebody to do a thing and then ignores
         * that they did it.
         *
         * Asking is nearly free here, and that is what makes it affordable on
         * the polling loop where the canary is otherwise forbidden: a
         * signed-out CLI fails its canary *before* reaching a model, so the
         * call that discovers "still signed out" spends no tokens. Only the
         * one that discovers "back" costs anything, and it costs it once.
         *
         * Spaced anyway, because each attempt is a process spawn.
         */
        const recheckAt = this.#authRecheckAt.get(route.service) ?? 0;
        const backend = this.#backendFor(route);
        const lifted =
          this.#now() >= recheckAt &&
          backend.canary !== undefined &&
          (await backend.canary(route.model)).healthy;

        if (!lifted) {
          if (this.#now() >= recheckAt) {
            this.#authRecheckAt.set(
              route.service,
              this.#now() + AUTH_RECHECK_MS,
            );
          }
          const kept = this.#withdrawnReport.get(route.service);
          if (kept !== undefined) this.serviceStates.set(route.service, kept);
          continue;
        }

        // Signed back in. Everything that made it withdrawn is forgotten, and
        // the pass below fills its entry from a live probe rather than from
        // the memory of a fault it no longer has.
        const wasSignedOut = this.#unauthenticated.delete(route.service);
        this.#unanswered.delete(route.service);
        this.#withdrawnReport.delete(route.service);
        this.#authRecheckAt.delete(route.service);
        this.#options.onEvent?.({
          type: wasSignedOut ? "service-signed-in" : "service-answering",
          service: route.service,
        });
        /* It just answered a real check, so the start pass below must not
           spend a second one on it, and its subscription has answered. */
        recheckedNow.add(route.service);
        if (options.canary === true) {
          subscription.set(route.backendId, { kind: "answered" });
        }
      }
      /*
       * Blocked until the clock says otherwise, and then advertised again
       * with nobody lifting a finger — 019 §3.2.
       *
       * A block whose end time is unknown is released here too, on the next
       * detection pass. That is deliberate: without a time the only
       * alternatives are to guess one or to withdraw the service until a
       * restart, and a service that never comes back is a worse failure than
       * one job that discovers the block is still on. One job re-establishes
       * it, which is the same cost the auth path pays.
       */
      const blockedUntil = this.#blocked.get(route.service);
      if (this.#blocked.has(route.service)) {
        if (blockedUntil !== undefined && this.#now() < blockedUntil) {
          /*
           * Carried across the reset above — S2, found by CW reading the code.
           *
           * This map is rebuilt from scratch each pass, and a blocked service
           * skips the probe that would fill its entry. So the state existed
           * for exactly one pass and then vanished: `byollm status` could
           * never say a service was blocked, let alone until when, though
           * acceptance §4 names that surface by name. The block is a fact
           * about right now, and a surface asking "what is true" has to be
           * able to read it.
           */
          const kept = this.#blockedReport.get(route.service);
          if (kept !== undefined) this.serviceStates.set(route.service, kept);
          continue;
        }
        /*
         * The lift is a state change too — S-2, 2026-09-04.
         *
         * Only the block was written. An until-less block withdraws for one
         * pass, recovers on the next, and `services.json` goes on saying "out
         * of quota: it needs time, not a fix" forever, about a service that
         * is answering. A file that is written when things get worse and
         * never when they get better is not a record, it is an accusation.
         *
         * **A withdrawal or restoration that `status` would report
         * differently is a state change, and every state change writes.**
         */
        this.#blocked.delete(route.service);
        this.#blockedReport.delete(route.service);
        this.serviceStates.delete(route.service);
        /* No write here: the probe below fills this entry back in and the
           pass writes once at the end. Writing twice would put an `absent`
           on the way to a state that is about to be known, which is a
           flicker in a file other processes poll. */
      }
      let usable = probed.get(route.service);
      if (usable === undefined) {
        const backend = this.#backendFor(route);
        const health = await backend.health();
        // If the backend enumerates its models, honour that: advertising a
        // model the server does not have would be advertising a lie.
        usable =
          health.healthy &&
          (health.models.length === 0 ||
            modelPresent(health.models, route.model));

        // The credentialed check, when asked for and when the backend has one.
        // Only after `health` passed — there is no sense spending a call on a
        // binary that is not there.
        /**
         * What the probe learned, kept beside the remedy that fixes it.
         *
         * Learned together, from the backend instance that knows both, so a
         * surface rendering the line later does not have to work out which
         * backend a service used in order to say how to sign it in.
         */
        const remedy =
          backend.signIn === undefined ? {} : { signIn: backend.signIn };
        if (!health.healthy) {
          /**
           * Not running is not the same as not installed — B056 / D4.
           *
           * The ruling: a configured-but-stopped LOCAL server advertises,
           * because it is available one spawn away and B050 starts it when a
           * job arrives. What that must not become is advertising a config
           * that names a server nobody installed — the fleet would claim work
           * it cannot serve, turning a site's clean no-runner silence into a
           * claimed-then-failed job, which is worse for them than saying
           * nothing.
           *
           * So the question is asked of the MACHINE: do we know a start
           * command, is the url on this machine, and is the binary actually
           * on PATH. Any no leaves the behaviour exactly as it was.
           */
          const baseUrl =
            this.#options.loaded.config.services[route.service]?.baseUrl;
          const onPath =
            this.#options.onPath === undefined
              ? {}
              : { onPath: this.#options.onPath };
          const startable = await startability({
            id: route.backendId,
            baseUrl,
            ...onPath,
          });
          /**
           * Startable is not the same as started — B087, a defect shipped in
           * .86.
           *
           * B056 advertises a stopped-but-installed server "because it is
           * available one spawn away and B050 starts it when a job arrives."
           * The first half is true and the second was not: the starter sits
           * behind a `spawnServer` seam that nothing in the repository
           * passes, so `ensureLocalServer` returns before it can do anything
           * and the job reaches a port with nothing listening.
           *
           * That is the exact outcome B056's own comment forbids — *"the
           * fleet would claim work it cannot serve, turning a site's clean
           * no-runner silence into a claimed-then-failed job, which is worse
           * for them than saying nothing."* It guarded the uninstalled case
           * and the installed-but-stopped case produced the same result by a
           * different route.
           *
           * So advertising is tied to the starter EXISTING rather than
           * switched off with a constant. Wire `spawnServer` and this
           * resumes on its own; leave it unwired and nothing is promised.
           * The two facts cannot drift apart, which a `false` here would
           * have allowed the moment somebody wired the seam and did not
           * think to look at this line.
           */
          const starts = this.#options.spawnServer !== undefined;
          usable = startable.startable && starts;
          this.serviceStates.set(route.service, {
            /**
             * Three answers, not two — B098.
             *
             * `missing` used to swallow every reason a service could not be
             * started, so a service this module has no command for was
             * reported as software the owner had not installed. On Todd's
             * machine that meant `byollm status` telling him to install
             * Ollama and MLX while both were installed and serving.
             *
             * Only `not-installed` is `missing`. The advertising decision is
             * unchanged: nothing here is offered either way.
             */
            state: startable.startable
              ? { kind: "stopped", model: route.model, starts }
              : startable.why === "not-installed"
                ? { kind: "missing" }
                : {
                    kind: "unstartable",
                    model: route.model,
                    ...(await this.#startableAs(route.backendId, baseUrl)),
                  },
            ...remedy,
          });
        } else if (options.canary !== true || backend.canary === undefined) {
          // Nothing was asked. Not a failure — see `ServiceState.unknown`.
          this.serviceStates.set(route.service, {
            state: { kind: "unknown", model: route.model },
            ...remedy,
          });
        } else {
          this.serviceStates.set(route.service, {
            state: { kind: "answers", model: route.model },
            ...remedy,
          });
        }

        if (
          usable &&
          options.canary === true &&
          backend.canary !== undefined &&
          !recheckedNow.has(route.service)
        ) {
          const known = subscription.get(route.backendId);
          if (known?.kind === "answered") {
            /* Trusted, not checked — part 5 B. Said as `unknown`, which
               renders as a working service and claims no check was made. */
            this.serviceStates.set(route.service, {
              state: { kind: "unknown", model: route.model },
              ...remedy,
            });
          } else if (known?.kind === "signed-out") {
            /* One sign-in for the whole subscription: asking again would
               spend a spawn to hear the same answer. */
            this.#withdrawSignedOut(route.service, known.detail, remedy);
            usable = false;
          } else {
            const proof = await backend.canary(route.model);
            const detail = proof.detail ?? "the check call did not succeed";
            if (proof.healthy) {
              subscription.set(route.backendId, { kind: "answered" });
            } else if (
              proof.failure === undefined ||
              proof.failure === "unauthorized"
            ) {
              /* A sign-in, in the CLI's own words — the state and its remedy
                 as they were. A check that carries no code is read as today
                 read every failure. */
              subscription.set(route.backendId, { kind: "signed-out", detail });
              this.#withdrawSignedOut(route.service, detail, remedy);
              usable = false;
            } else {
              /* Anything else is this model, not the account: withdraw this
                 one and let the next of the subscription be checked. */
              this.#withdrawUnanswered(
                route.service,
                route.model,
                detail,
                remedy,
              );
              usable = false;
            }
          }
        }
        probed.set(route.service, usable);
      }
      if (!usable) continue;

      /* `llm.tools` needs more than a healthy server: a model that calls a
         function and reads what it returns (byollm_012 §7). */
      if (route.kind === "llm.tools" && !(await this.#callsTools(route))) {
        continue;
      }

      /* Reading and making images need more than a healthy server: a model
         that sees the red square, or a backend that returns image bytes
         (byollm_021 §5). A 200 alone advertises neither. */
      if (
        (route.kind === "llm.vision" || route.kind === "llm.image") &&
        !(await this.#imageKindPasses(route))
      ) {
        continue;
      }

      capabilities.push({
        kind: route.kind,
        service: route.service,
        backendId: route.backendId,
        backendClass: route.backendClass,
        model: route.model,
        // What this device's CLI knows, so the dashboard suggests from the
        // machine rather than from a list the cloud last heard about —
        // byollm_017 ruling 3. Omitted when there is nothing to suggest:
        // absent is "nothing to offer", and `[]` on the wire would invite a
        // reader to render "no models available" for a local server that
        // serves whatever has been pulled onto it.
        ...(knownModelsFor(route.backendId).length === 0
          ? {}
          : { knownModels: [...knownModelsFor(route.backendId)] }),
        offerScope: route.offerScope,
      });
    }

    this.#capabilities = capabilities;
    /* Every pass ends by saying what it found — S-2, both entry points.
       `byollm run` wired the writer and never called it, so a daemon that
       started, probed and settled left `status` reading whatever the last
       `connect` had written. The dirty check inside keeps a settled machine
       from writing a file every heartbeat. */
    this.#writeServiceStates();
    return capabilities;
  }

  /**
   * The tool probe's verdict for each `llm.tools` service, for the surfaces
   * that must say why it is not advertised (`byollm services`).
   */
  get toolsProbes(): ReadonlyMap<string, ToolsProbe> {
    return this.#toolsProbes;
  }

  readonly #toolsProbes = new Map<string, ToolsProbe>();

  /**
   * Ask the probe, once a session for each answer that will not change.
   *
   * A verdict from a model that answered is held: the probe costs a model
   * call (and, on a hosted service, money), and the same model asked again
   * gives the same answer. A service that did not answer is asked again on
   * the next pass, because that is about the server, not the model.
   */
  async #callsTools(route: ResolvedRoute): Promise<boolean> {
    const held = this.#toolsProbes.get(route.service);
    if (held !== undefined && held.kind !== "unanswered") {
      return held.kind === "calls-tools";
    }
    const verdict = await probeTools(this.#backendFor(route), route.model);
    this.#toolsProbes.set(route.service, verdict);
    return verdict.kind === "calls-tools";
  }

  /**
   * Each image route's last probe verdict, keyed `service kind`, for the
   * surfaces that must say why one is not advertised (`byollm services`).
   */
  get imageProbes(): ReadonlyMap<string, ImageProbe | undefined> {
    return this.#imageVerdicts;
  }

  readonly #imageVerdicts = new Map<string, ImageProbe | undefined>();
  #imageProbeStore: ImageProbeStore | undefined;

  /**
   * Ask the image probe for a route, or reuse its answer — byollm_021 §5.
   *
   * A verdict from a service that answered is reused for
   * {@link IMAGE_PROBE_REUSE_MS}: the image probe is a paid call on a metered
   * backend, so it runs when the owner adds the kind (no verdict yet) and on
   * `--probe-images`, never per heartbeat. A service that did not answer is
   * asked again next pass — that is about the server, not the model.
   */
  async #imageKindPasses(route: ResolvedRoute): Promise<boolean> {
    this.#imageProbeStore ??=
      this.#options.imageProbes ?? memoryImageProbeStore();
    const store = this.#imageProbeStore;
    const key = imageProbeKey(route);
    const mode = this.#options.probeImages ?? "when-due";
    const held = await store.get(key);
    const fresh =
      held !== undefined &&
      held.kind !== "unanswered" &&
      this.#now() - held.at < IMAGE_PROBE_REUSE_MS;
    let verdict = held;
    if (mode === "now" || (mode === "when-due" && !fresh)) {
      const backend = this.#backendFor(route);
      const now = this.#now();
      if (route.kind === "llm.vision") {
        verdict = await probeVision(backend, route.model, now);
      } else {
        const images =
          this.#options.loaded.config.services[route.service]?.images;
        verdict = await probeImages(
          backend,
          route.model,
          images?.probeSize ?? images?.sizes.square ?? "1024x1024",
          now,
        );
      }
      await store.set(key, verdict);
    }
    this.#imageVerdicts.set(`${route.service} ${route.kind}`, verdict);
    /* `when-due` reprobed anything stale above, so what is held is fresh;
       `never` reports what is held, however old, and spends nothing. */
    return verdict?.kind === "passes";
  }

  #backendFor(route: ResolvedRoute): Backend {
    const key = `${route.service}:${route.backendId}`;
    let backend = this.#backends.get(key);
    if (!backend) {
      backend =
        this.#options.backendFactory?.(route) ??
        createBackend(route.backendId, {
          baseUrl: route.baseUrl,
          apiKeyEnv: route.apiKeyEnv,
        });
      this.#backends.set(key, backend);
    }
    return backend;
  }

  /**
   * Has this route spent the owner's daily ceiling on other people's work?
   *
   * Only meaningful for `metered` routes; `free` and `subscription` never
   * reach here in a way that matters, because the matcher refuses them for
   * other reasons first ({@link MUSTS.METERED_REQUIRES_CEILING}).
   */
  #spendCeilingReached(route: ResolvedRoute): boolean {
    if (route.cost !== "metered") return false;
    return this.#options.spend.hasReachedCeiling(
      route.service,
      route.spendDailyCapCents,
      this.#now(),
    );
  }

  /**
   * Does this other person's job count toward the community job caps?
   *
   * Not when it is a teammate's job on a metered service the owner shared
   * with a ceiling, unless the owner set `community.countTeamJobs`: that work
   * is already counted, in dollars, against a limit the owner chose, and
   * counting it a second time as a stranger's job is what stopped Lis at
   * twenty an hour on a service that had spent $0.80 of $25.00 (10-22).
   *
   * Everything else is counted, and that is the bound byollm_016 §5 and
   * byollm_001 lean on: a free service is the owner's GPU, which no dollar
   * ceiling bounds, so a teammate's runaway loop there still stops at the
   * hourly cap. An unresolved route counts — the safe direction for a
   * question asked about somebody else's work.
   *
   * "Metered" is the cost class this daemon resolved for the service, and
   * "team" is a team-scoped service reached under a signed grant — never
   * anything the job says about itself (owl, #15096). The grant has already
   * been verified by `#grantAdmits` on every path that reaches here; asking
   * for it again is what keeps a future caller that skips admission from
   * inheriting the exemption.
   */
  #countsTowardJobCaps(
    /* `object`, because `runJob`'s `ClaimedJob` does not declare the grant
       its stub carried in — asked of the value, not the type. */
    job: object,
    route: ResolvedRoute | undefined,
  ): boolean {
    const granted = "grant" in job && job.grant !== undefined;
    if (route === undefined || !granted) return true;
    if (this.#options.loaded.config.community.countTeamJobs) return true;
    const boundedBySpend =
      route.cost === "metered" &&
      route.offerScope === "team" &&
      route.spendAcknowledged &&
      route.spendDailyCapCents !== undefined;
    return !boundedBySpend;
  }

  /**
   * The route a job takes — byollm_016 Phase B, both sides of it.
   *
   * Was `routes.find((r) => r.kind === kind)`, which was correct while a kind
   * had exactly one route and became a coin-flip the moment the menu started
   * travelling: it would have handed an unselected job to whichever service
   * sorted first, which is the guess `withheld` exists to refuse.
   *
   * A named service is matched exactly and never approximately. `undefined`
   * here means refuse — not fall back to the default — because serving a
   * selection from something else is the substitution `NO_PAYLOAD_ROUTING`
   * forbids, and the daemon is the party that owns that rule. The hub already
   * matched on the same pair; this is the second check, for the same reason
   * the allowlist is checked twice.
   */
  #routeFor(kind: string, service?: string): ResolvedRoute | undefined {
    const routes = this.#options.loaded.routes;
    if (service !== undefined) {
      return routes.find(
        (route) => route.kind === kind && route.service === service,
      );
    }
    return routes.find((route) => route.kind === kind && route.isDefault);
  }

  /**
   * Who this device will serve, and on whose authority — Amendment G, B2.
   *
   * Two regimes, and never both at once. The one that applies is decided by
   * whether this pairing pinned a control-plane key, which is the honest
   * question: a key means this upstream has a control plane that authors
   * grants, and a device that pinned one knows whose word to check them
   * against.
   *
   * **With a key**, the grant decides. Nothing local adds and nothing local
   * subtracts — the document is the whole answer, and this device's job is to
   * establish that it is genuine, fresh, unspent, and about work this device
   * actually offers to this person.
   *
   * **Without one**, the owner's own work is the only work that runs. Direct
   * mode has no control plane, so there is no signature that could tell this
   * device a stranger may use it, and a local list of names would be back to
   * believing the site's per-job claim about who its users are — the thing
   * Amendment G property 1 outlawed, wearing an allowlist costume. Ruled
   * 2026-08-26: direct mode is owner-only.
   *
   * The two never combine, and there is no third.
   */
  #grantAdmits(job: ClaimedStub): { ok: true } | { ok: false; reason: string } {
    const key = this.#controlPlanePublic;
    if (key === undefined) {
      // Direct mode. `matchAudience` still runs and still refuses a stranger
      // at `private` scope; this only has to make sure a `team` offer does
      // not admit one, since there is nothing here that could have checked
      // who they are.
      return job.owner === this.#options.owner
        ? { ok: true }
        : {
            ok: false,
            reason:
              "this device serves its owner only — it is not paired with a " +
              "relay, so nothing here can tell it who anybody else is " +
              "(`byollm connect <relay>` to share it)",
          };
    }

    const grant = job.grant;
    if (grant === undefined) {
      // **Refused, not admitted by default.** An upstream with a control
      // plane authors a grant for every job it routes, including the owner's
      // own, so a claimed job without one is either a relay that dropped it
      // or a version skew — and both are answered the same way, because a
      // device cannot tell them apart and must not guess in the open
      // direction.
      this.#noteGrantRefusal("absent", job.id);
      return {
        ok: false,
        reason:
          `no grant arrived with job ${job.id}, and this device only runs ` +
          "relayed work its control plane has signed for",
      };
    }

    // The signature first, plus everything the signature is
    // *about* — that this grant names this device's owner, this job, and a
    // moment close enough to now to still mean something.
    const refusal = verifyGrant({
      grant,
      owner: this.#options.owner,
      jobId: job.id,
      controlPlanePublic: key,
      now: this.#now(),
    });
    if (refusal !== null) {
      this.#noteGrantRefusal(refusal, job.id);
      return { ok: false, reason: this.#grantRefusalText(refusal, grant) };
    }

    /**
     * Still check one: the grant must be about this job's *person*.
     *
     * `verifyGrant` binds the document to this device's owner and to this job
     * id. Neither says anything about who the work belongs to, and the stub's
     * `owner` is a claim by the party that routed it. A grant written for bob
     * attached to a job stubbed as carol's would otherwise admit carol —
     * every signature valid, the wrong person served, and the budget charged
     * against a name nobody authorised.
     *
     * The grant wins because it is the signed one. They are never reconciled,
     * only refused: two answers to "whose work is this" is exactly the shape
     * that must not survive the consolidation.
     */
    if (grant.user !== job.owner) {
      this.#noteGrantRefusal("wrong-user", job.id);
      return {
        ok: false,
        reason: "the grant for this job names a different user than the job",
      };
    }

    /**
     * And about this job's *slot* — the same law, applied to the rest of it.
     *
     * `user` was the first field where the signed document and the unsigned
     * stub could disagree, and the rule ratified there is general: **the
     * signature's word is the only word, and disagreement is refusal.** It was
     * applied to one field and left off two, which is how a law becomes a
     * special case.
     *
     * `kind` and `purpose` are what the control plane *resolved against*. The
     * grant says "for this purpose, at this kind, use this service", and the
     * route is then selected with `job.kind` — a value the routing party
     * chose. A relay that keeps the job id and rewrites `kind` runs the
     * resolved service under a slot the person never mapped: a different
     * per-kind limit, a different sizeClass bucket, and a consent that was
     * never given for it.
     *
     * An absent `purpose` on the stub resolves to {@link RESERVED_PURPOSE},
     * which is exactly what the engine did before signing — so the comparison
     * is against the same value the engine used, not against a raw `undefined`
     * that would refuse every single-purpose site.
     */
    /**
     * And about this job's *site*.
     *
     * Job ids are chosen per site — a daemon serving two sites can hold two
     * different jobs called `job_1` — so a grant authored for one site's
     * `job_1` satisfied every other check against another site's. The signed
     * field that should have caught it was in the control plane's namespace,
     * which this device has no way to resolve; it now carries the key id
     * pinned at approval, so the comparison is direct.
     */
    if (grant.site !== job.site) {
      this.#noteGrantRefusal("wrong-site", job.id);
      return {
        ok: false,
        reason: "the grant for this job names a different site than the job",
      };
    }

    if (grant.kind !== job.kind) {
      this.#noteGrantRefusal("wrong-kind", job.id);
      return {
        ok: false,
        reason: "the grant for this job names a different kind than the job",
      };
    }

    if (grant.purpose !== (job.purpose ?? RESERVED_PURPOSE)) {
      this.#noteGrantRefusal("wrong-purpose", job.id);
      return {
        ok: false,
        reason: "the grant for this job names a different purpose than the job",
      };
    }

    /* The record of what has already been admitted is unreadable, so every
       grant is refused until nothing in it could have mattered. Checked here,
       with the other grant refusals, because that is what this is: the device
       cannot tell a first admission from a second, and admitting on a guess
       is the replay this whole path exists to stop. */
    const blocked = this.#spentGrants.blockedReason(this.#now());
    if (blocked !== undefined) {
      this.#noteGrantRefusal("replayed", job.id);
      return {
        ok: false,
        reason:
          "this device cannot read its record of used grants, so it is " +
          "refusing relayed work until that record can be trusted again",
      };
    }

    // Replay: a grant admits one job, once.
    if (this.#spentGrants.has(grant.grantId, this.#now())) {
      this.#noteGrantRefusal("replayed", job.id);
      return {
        ok: false,
        reason:
          "this grant has already been used — a grant admits one job, once",
      };
    }

    return { ok: true };
  }

  /**
   * Say something about the clock *before* it costs anybody work.
   *
   * `serverTime` has been on every heartbeat response since the field was
   * added, with a docstring saying what it is for, and the daemon read
   * `.sites`, `.successions`, `.awaitingConsent`, `.lost` and `.cancel` and
   * never this one — the ruled proactive half of the skew warning, dead since
   * it was ruled.
   *
   * The reactive half already existed and is the wrong half on its own: a
   * refusal names the clock only once drift has passed
   * {@link GRANT_MAX_AGE_MS}, by which point every relayed job has already
   * been refused. The window between {@link CLOCK_SKEW_WARN_MS} and that is
   * precisely where a warning is worth something — the device still works,
   * and its owner can fix an ntp problem before it becomes an outage.
   *
   * Warned once per crossing rather than every beat. A daemon heartbeats
   * every few seconds and a clock stays wrong for as long as it takes
   * somebody to notice; a line per beat is how a real warning becomes noise
   * that gets filtered. The state resets when the clock comes back, so a
   * second drift warns again.
   */
  #noteClockSkew(serverTime: number): void {
    // Signed: **behind** and **ahead** are different remedies and the sign is
    // the only thing that says which. Reported as the device sees it — a
    // positive number means this machine is ahead of its control plane.
    const skew = this.#now() - serverTime;
    const past = Math.abs(skew) > CLOCK_SKEW_WARN_MS;

    if (past && !this.#clockWarned) {
      this.#clockWarned = true;
      this.#options.onEvent?.({ type: "clock-skew", skewMs: skew });
    } else if (!past && this.#clockWarned) {
      this.#clockWarned = false;
      this.#options.onEvent?.({ type: "clock-recovered", skewMs: skew });
    }
  }

  /**
   * Say why, in words that send somebody to the right place.
   *
   * The clock gets named rather than implied. A device whose clock disagrees
   * with its control plane by more than {@link GRANT_MAX_AGE_MS} refuses
   * every grant it is sent, and "this grant expired" is a true sentence that
   * would have somebody debugging the relay for an afternoon. Past
   * {@link CLOCK_ATTRIBUTION_MS} of apparent disagreement the refusal says
   * what is actually wrong; below it the clock is not the story and saying so
   * would send them to check ntp about something else.
   */
  #grantRefusalText(refusal: GrantRefusal, grant: SignedGrant): string {
    const skew = this.#now() - grant.issuedAt;
    const clockIsTheStory =
      (refusal === "expired" || refusal === "from-the-future") &&
      Math.abs(skew) > GRANT_MAX_AGE_MS + CLOCK_ATTRIBUTION_MS;
    if (clockIsTheStory) {
      return (
        `this device's clock disagrees with its control plane by about ` +
        `${String(Math.round(Math.abs(skew) / 1000))}s, so every grant it is ` +
        `sent looks ${refusal === "expired" ? "expired" : "post-dated"} — ` +
        "fix the clock, not the relay"
      );
    }
    switch (refusal) {
      case "expired":
        return "the grant for this job was signed too long ago to honour";
      case "from-the-future":
        return "the grant for this job is dated in the future";
      case "wrong-owner":
        return "the grant for this job was written for a different device owner";
      case "wrong-job":
        return "the grant that arrived was written for a different job";
      case "bad-signature":
        return (
          "the grant for this job is not signed by the control plane this " +
          "device paired with"
        );
    }
  }

  #noteGrantRefusal(refusal: GrantRefusalCause, jobId: string): void {
    this.#options.onEvent?.({ type: "grant-refused", refusal, jobId });
  }

  /**
   * Decide whether this machine will run a claimed job.
   *
   * The upstream already applied its own version of these rules, and that is
   * not what this checks. This is the device enforcing against the upstream.
   *
   * **Four checks, and they are now the whole of it** — Amendment J folded
   * consent, membership, admission and selection into one signed document, so
   * what remains on this side is the entire defence:
   *
   * 1. **the signature**, against the key pinned at pairing, over a document
   *    that must name this owner, this job and this job's user;
   * 2. **replay** — a grant admits one job, once;
   * 3. **offer-consistency** — the service the grant names is one this device
   *    actually offers, for this kind;
   * 4. **private is absolute** — a `private` service runs the owner's work
   *    and nobody else's, whatever any grant says.
   *
   * Four is deliberately load-bearing. A bug in any one of them is a bug in
   * consent, membership, admission and selection at once, which is the price
   * of the consolidation and the reason each has its own test and its own
   * mutation.
   *
   * Check 4 is structural rather than written here, and that is the strongest
   * form it can take: {@link matchAudience} only consults `admits` in its
   * `team` branch, so a `private` service refuses a stranger before any grant
   * is looked at. **No compromise of a control plane can grant somebody
   * else's job onto a private service**, because the code path that would
   * carry the grant is not reached.
   *
   * A job that fails here is released with reason `refused`, which the
   * upstream remembers so it is never offered back.
   */
  admit(
    job: ClaimedStub,
  ): { ok: true } | { ok: false; reason: string; brake?: BudgetRefusal } {
    // Before anything else, and before a payload is fetched: is this a site
    // this machine serves? `#pinFor` asks the same question at seal time,
    // which is *after* a backend has been paid to answer a prompt from a site
    // nobody here approved. Asked here, the answer costs a release.
    if (this.#options.identity && !this.#sites.has(job.site)) {
      return {
        ok: false,
        reason:
          `this device does not serve site ${job.site} ` +
          `(serving ${[...this.#sites.keys()].sort().join(", ") || "nothing"})`,
      };
    }

    // Checks one and two.
    const granted = this.#grantAdmits(job);
    if (!granted.ok) return granted;

    /**
     * Check three, first half: whose choice of service is this?
     *
     * On a relayed route, the grant's — it carries the resolution the control
     * plane made from this person's own mapping, and there is nothing else to
     * consult. A guard used to sit here refusing a stub that named a
     * *different* service, because for one release both could speak. Amendment
     * L took the field off the stub, so the disagreement it caught is now
     * unrepresentable rather than refused, and the guard went with the field.
     *
     * `undefined` is direct mode, where there is no control plane and the
     * owner's own defaults answer under the ambiguity law as shipped.
     */
    const requested = job.grant?.service;

    // Check three, second half: do we actually offer it, for this kind? An
    // unknown or unrouted kind is refused, never guessed
    // ({@link MUSTS.KIND_TYPED_ONLY}), and a grant naming a service this
    // device does not serve is refused the same way — the control plane
    // chooses from what this device advertised, and anything else is either
    // stale or forged.
    const route = this.#routeFor(job.kind, requested);
    if (!route) {
      return { ok: false, reason: REFUSAL_MESSAGES["no-capability"] };
    }

    const match = matchAudience(
      {
        owner: job.owner,
        audience: job.audience,
        // No `audienceAllow`: it is not on the wire any more (cloud_008
        // §0.2), and this is the branch that made it look load-bearing. It
        // narrowed a decision `admits` below already owns — the site
        // could only ever agree with the daemon's own list or contradict it,
        // and nothing wrote down which won.
      },
      {
        owner: this.#options.owner,
        offerScope: route.offerScope,
        cost: route.cost,
        spend: {
          acknowledged: route.spendAcknowledged,
          ceilingReached: this.#spendCeilingReached(route),
        },
        // Checks three and four, applied by the one function that owns the
        // audience law. `true` here is not a shortcut: `#grantAdmits` above
        // is what earned it, and this predicate is only *reached* for a
        // `team` service — which is what makes check 4 structural.
        admits: () => true,
      },
    );
    if (!match.ok) {
      return { ok: false, reason: REFUSAL_MESSAGES[match.refusal] };
    }

    if (job.owner !== this.#options.owner) {
      /**
       * A CHEAP EARLY REFUSAL OF WHAT CANNOT FIT — B188, #5738.
       *
       * From the stub's bucket, because admission happens before the payload
       * is fetched. **This refuses only what cannot fit; it is not the gate.**
       * The gate is {@link ByollmRunner.#withinCommunityBudget}, which
       * measures the opened payload with `payloadTextLength` against the
       * same limit — and it runs on every path that reaches a backend for
       * another person's job.
       *
       * So the bucket's FLOOR is charged, not its ceiling. The ceiling was
       * charged here until #5738, on the argument that refusing too eagerly
       * is the safe direction; but `large`'s ceiling is `Infinity`, so every
       * declared-large job from a teammate was refused at every
       * `maxPayloadChars` the owner could set, and raising the limit — which
       * `byollm status` tells them to do — changed nothing. And `sizeClass`
       * is declared by whoever enqueued the job, so the ceiling never bounded
       * anything a liar sent anyway (the 08-27 review: `small`, at ~40x).
       *
       * The cost, stated plainly: an owner whose limit sits between a
       * bucket's floor and its ceiling — say 10,000 against a declared
       * `medium` — now fetches and opens that job before refusing it, where
       * a job of 9,000 characters runs. The download is bounded by
       * `MAX_ENVELOPE_BYTES`, which the upstream enforces when the site
       * deposits the envelope (this daemon does not cap the fetch itself),
       * and the `refused` release after measurement stops the job being
       * offered here again. No backend is reached.
       *
       * `unbounded` is refused here and only here, without a brake: it has
       * no size to measure, and `community.maxPayloadChars` — the remedy the
       * payload brake's status line names — cannot admit it at any value.
       * Closed until byollm_006 defines how a streamed job is budgeted.
       */
      if (job.sizeClass === "unbounded") {
        return { ok: false, reason: UNBOUNDED_COMMUNITY_REFUSAL };
      }
      const floor = sizeClassFloor(job.sizeClass);
      const decision = this.#options.budgets.check(
        this.#now(),
        floor,
        this.#countsTowardJobCaps(job, route),
      );
      if (!decision.ok) {
        return {
          ok: false,
          /* `check` says "this one is N", which of a floor would claim a
             measurement nobody made. The declaration is what is known. */
          reason:
            decision.refusal === "payload-too-large"
              ? `community jobs are limited to ` +
                `${String(this.#options.budgets.usage(this.#now()).limits.maxPayloadChars)} ` +
                `characters; this one is declared ${job.sizeClass}, which is ` +
                `at least ${String(floor)}`
              : decision.detail,
          brake: decision.refusal,
        };
      }
    }

    /**
     * The first job from a site this machine has never served — Amendment K.
     *
     * Here, on the admitted path and before {@link runJob} touches a backend,
     * because the mitigation for "site policy moved to the account" is that
     * the machine says so *first*. Fired after the grant verified, so it is
     * evidence rather than a guess: a site the relay merely mentioned has not
     * asked this device for anything yet.
     */
    const withTools = job.kind === "llm.tools";
    const servedKey = withTools ? `${job.site} tools` : job.site;
    if (!this.#served.has(servedKey)) {
      this.#served.add(servedKey);
      this.#served.add(job.site);
      const site = this.#sites.get(job.site);
      this.#options.onEvent?.({
        type: "now-serving",
        site: job.site,
        fingerprint: site ? fingerprint(site.identity) : job.site,
        ...(withTools ? { withTools: true } : {}),
      });
    }

    // Spent only now, on the way out. A grant burned by a refusal would make
    // the retry that follows fail for a second, unrelated reason — and the
    // upstream re-offers with a *fresh* grant anyway, so there is nothing to
    // protect against by burning it early.
    if (job.grant !== undefined) {
      const burned = this.#spentGrants.spend(
        job.grant.grantId,
        job.grant.issuedAt,
        this.#now(),
      );
      /* The burn has to outlive this process or it is not protection at all.
         A job admitted on a note that was never written is a job whose second
         delivery, after a restart, looks exactly like its first. */
      if (!burned) {
        this.#noteGrantRefusal("replayed", job.id);
        return {
          ok: false,
          reason:
            "this device could not durably record that this grant was used, " +
            "so it is refusing the job rather than risk running it twice",
        };
      }
    }

    return { ok: true };
  }

  /**
   * Execute one admitted job.
   *
   * Order is load-bearing: the ingress write is awaited *before* the backend
   * is touched ({@link MUSTS.INGRESS_LOGGED_BEFORE_EXECUTION}), so a job that
   * hangs the machine still leaves a record of what it was.
   */
  /**
   * Bring up the local server behind this route, if there is one to bring up.
   *
   * Everything it needs is asked of the route and the config rather than
   * assumed: whether the service is HTTP-class at all, whether its url is on
   * this machine, and whether the id is one whose start command we can say.
   * Any "no" leaves the behaviour exactly as it was, and costs no request.
   *
   * **`spawnServer` absent means nothing is ever started.** The daemon that
   * runs jobs passes one; `connect`, `services` and `status` build runners
   * too, and none of them should be able to start a model server as a side
   * effect of asking a question.
   */
  /**
   * The type that WOULD be started at this address, for the owner's line —
   * B098's offer, reaching `byollm status`.
   *
   * Asks `startableAt`, the one function `byollm diagnose` asks, and then
   * asks `startability` of THAT type at this address — so the offer is made
   * only where taking it would actually work: loopback, a start command, and
   * the binary on PATH. Retyping a service into one that then reads "not
   * found" is a remedy that moves the problem rather than fixing it.
   */
  async #startableAs(
    configured: BackendId,
    baseUrl: string | undefined,
  ): Promise<{ startableAs?: BackendId }> {
    if (baseUrl === undefined || !isLoopback(baseUrl)) return {};
    let origin: string;
    try {
      origin = new URL(baseUrl).origin;
    } catch {
      return {};
    }
    const id = startableAt(origin);
    if (id === undefined || id === configured) return {};
    const would = await startability({
      id,
      baseUrl,
      ...(this.#options.onPath === undefined
        ? {}
        : { onPath: this.#options.onPath }),
    });
    return would.startable ? { startableAs: id } : {};
  }

  /**
   * Should this machine take a job that loads a model right now — B080.
   *
   * Returns the decision, or `undefined` when there was nothing to decide:
   * no reader injected, or a route that holds no model here. Both are
   * silence rather than an admit, because an admit gets logged and a line
   * per job saying "this is a proxy" is volume with no fact in it.
   *
   * Asked HERE, at dispatch, and not at start-up. The hazard that actually
   * happened on 09-08 was not a stopped server being started — it was a
   * running one loading 17 GB because a job arrived, and the only moment
   * that can be refused is the moment the job arrives.
   *
   * Memory is read only when the guard applies, so the `vm_stat` spawn is
   * paid on the routes it can protect and on no others. `guardApplies` is
   * the gate's own function, not a second opinion — B085 was exactly a
   * second place answering a question this one already answers.
   */
  async #memoryDecision(
    route: ResolvedRoute,
    jobId: string,
  ): Promise<{ admit: boolean; why: string } | undefined> {
    const read = this.#options.readMemory;
    if (read === undefined) return undefined;
    if (
      !guardApplies({
        backendId: route.backendId,
        baseUrl: route.baseUrl,
        model: route.model,
      })
    ) {
      return undefined;
    }
    const { memory, pressure } = await read();
    const decision = memoryGate({
      backendId: route.backendId,
      baseUrl: route.baseUrl,
      model: route.model,
      memory,
      pressure,
      /**
       * The owner's floor, and passing it is the whole of B090 — B090.
       *
       * The field without this line is the worse half of the two: it would
       * parse, validate, appear in `byollm status`, and change nothing,
       * because the gate would go on using {@link DEFAULT_FLOOR_BYTES}. An
       * owner who followed the release note would set a number that does
       * nothing — which is worse than the note being wrong, since it fails
       * silently and looks like it worked.
       */
      floorBytes: this.#options.loaded.config.minAvailableMemoryBytes,
    });
    /* Every decision, admits included — byollm_022 asks for the distribution,
       and a log of refusals alone cannot say how close the admits ran. */
    await this.#options.ingress.recordMemory({
      at: this.#now(),
      jobId,
      backendId: route.backendId,
      decision,
      memory,
      pressure,
    });
    return decision;
  }

  /**
   * Start the server if needed, then run the job on it.
   *
   * Extracted so the gate above reads as one decision with two outcomes
   * rather than an early return threaded past a long call — and so that
   * "start the server" and "ask the server" stay on the same side of the
   * guard. They have to: starting one is the expensive half.
   */
  async #runOnBackend(
    route: ResolvedRoute,
    backend: Backend,
    prompt: string,
    context: {
      community: boolean;
      limits: LoadedConfig["config"];
      signal: AbortSignal;
      /**
       * When the job stops being worth doing — the stub's own TTL.
       *
       * `Infinity` when a caller assembled a job without one, which yields the
       * unclamped ceiling: the behaviour that existed before B199, rather than
       * a zero that would refuse every job.
       */
      deadlineAt: number;
    },
  ): Promise<BackendResult> {
    await this.#ensureLocalServer(route, backend);
    const { community, limits } = context;
    const ceiling = community
      ? Math.min(limits.community.maxWallClockMs, limits.limits.maxWallClockMs)
      : limits.limits.maxWallClockMs;
    /**
     * Never grind past the moment the answer stopped being wanted — B199.
     *
     * Todd's four-tab test: the box claimed two chat jobs and produced no
     * outcome for ten minutes. They were not hung — they were grinding toward
     * `maxWallClockMs`, **600,000 ms by default, while the job's own TTL was
     * 120,000** and the page had stopped watching at 45,000.
     *
     * **The loss is not the wasted work, it is the slot.** A held slot is a
     * device that claims nothing (B196), so at the default concurrency two
     * dead jobs silence a box for ten minutes. `.89` fixes the LEAK; a slot
     * held by a live child grinding past its job's death is a different loss
     * and nothing addressed it.
     *
     * The stub carries the deadline and the daemon knows the time, so the
     * ceiling is simply the smaller of the two. An owner who sets a long wall
     * clock still gets it — for jobs whose sites are still waiting.
     */
    const remaining = context.deadlineAt - this.#now();
    if (remaining <= 0) {
      /* Already past its TTL when we reached it. Spawning here would burn a
         slot on an answer nobody can still receive, and `process-backend`'s
         own guard would report it as "no time limit was set", which names the
         wrong problem. */
      return {
        ok: false,
        code: "backend-error",
        message:
          "this job's deadline passed before it could start, so it was not run",
        durationMs: 0,
      };
    }
    return backend.execute({
      prompt,
      model: route.model,
      timeoutMs: Math.min(ceiling, remaining),
      maxOutputBytes: community
        ? Math.min(
            limits.community.maxOutputBytes,
            limits.limits.maxOutputBytes,
          )
        : limits.limits.maxOutputBytes,
      signal: context.signal,
    });
  }

  /**
   * Run an `llm.tools` job's loop — byollm_012 §5, §7, §8, §9.
   *
   * The budget is min(payload's `maxToolCalls`, the purpose's), computed
   * here; admission has already held the payload to the purpose's, and the
   * protocol's ceiling is not recomputed because the schema that parsed the
   * payload already enforces it. The context cap is the purpose's `maxToolResultChars`. Each call
   * is logged, then sealed to the job's own site — the pin the payload was
   * opened against — and sent under the job's lease.
   */
  async #runTools(
    job: ClaimedJob,
    route: ResolvedRoute,
    backend: Backend,
    prompt: string,
    context: {
      community: boolean;
      limits: LoadedConfig["config"];
      signal: AbortSignal;
      deadlineAt: number;
    },
  ): Promise<ToolLoopRun> {
    await this.#ensureLocalServer(route, backend);
    const payload = job.payload as ToolsPayload;
    const identity = this.#options.identity;
    if (!identity) {
      throw new Error("this daemon has no keys, so it cannot seal a tool call");
    }
    const site = job.site;
    if (site === undefined) {
      /* A call is sealed to the job's site, so a job that names none has
         nowhere its calls could go. Every claimed stub names one. */
      throw new Error(`job ${job.id} names no site to send its tool calls to`);
    }
    const keys = await identity.keys();
    const pinned = this.#pinFor({ id: job.id, site });
    const { community, limits } = context;
    const siteField = { site };
    const client = this.#options.client;
    const lease = { jobId: job.id, leaseId: job.lease.id };
    const ingress = this.#options.ingress;
    const at = () => this.#now();
    const toolWait =
      this.#options.toolWait ??
      ((ms: number) =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, ms);
        }));

    return runToolLoop({
      backend,
      model: route.model,
      jobId: job.id,
      prompt,
      declarations: payload.tools,
      budget: Math.min(
        payload.maxToolCalls ?? payload.purposeLimits.maxToolCalls,
        payload.purposeLimits.maxToolCalls,
      ),
      maxResultChars: payload.purposeLimits.maxToolResultChars,
      turnCeilingMs: community
        ? Math.min(
            limits.community.maxWallClockMs,
            limits.limits.maxWallClockMs,
          )
        : limits.limits.maxWallClockMs,
      maxOutputBytes: community
        ? Math.min(
            limits.community.maxOutputBytes,
            limits.limits.maxOutputBytes,
          )
        : limits.limits.maxOutputBytes,
      deadlineAt: context.deadlineAt,
      signal: context.signal,
      now: at,
      wait: toolWait,
      transport: clientToolTransport(client, {
        runnerId: this.#options.runnerId,
        ...lease,
      }),
      seal: (call: ToolCall) =>
        seal({
          /* Parsed before it is sealed, like everything this daemon seals:
             the site parses it strictly, and an extra key would be refused
             there rather than here. */
          plaintext: JSON.stringify(ToolCall.parse(call)),
          senderKeys: keys,
          // The job's own site, by the stub — never "the" site: a device that
          // serves two would otherwise send one site's call to the other.
          recipientEncryptionPublic: pinned.encryption,
          context: {
            jobId: job.id,
            senderKeyId: keyId(publicIdentityOf(keys).identity),
            recipientKeyId: keyId(pinned.identity),
            deadlineAt: this.#now() + ENVELOPE_MAX_AGE_MS,
            direction: "tool-call",
          },
        }),
      open: async (envelope) => {
        if (envelope.senderKeyId !== site) return null;
        const opened = await open({
          envelope,
          recipientKeys: keys,
          senderIdentityPublic: pinned.identity,
          expected: {
            jobId: job.id,
            senderKeyId: keyId(pinned.identity),
            recipientKeyId: keyId(publicIdentityOf(keys).identity),
            direction: "tool-result",
          },
        });
        return opened.ok ? opened.plaintext : null;
      },
      log: {
        call: (entry) =>
          ingress.recordToolCall({
            at: at(),
            jobId: job.id,
            ...siteField,
            audience: job.audience,
            ...entry,
          }),
        outcome: (entry) =>
          ingress.recordToolOutcome({
            at: at(),
            jobId: job.id,
            ...siteField,
            ...entry,
          }),
        dropped: (entry) =>
          ingress.recordToolDropped({
            at: at(),
            jobId: job.id,
            ...siteField,
            ...entry,
          }),
      },
    });
  }

  /**
   * Run an `llm.vision` or `llm.image` job — byollm_021 §1–§6.
   *
   * Vision: download and open each input image (stopping each download at its
   * declared size, refusing anything that does not decrypt, hash or sniff as
   * declared), then one call with the parts. Image: one call that returns
   * bytes — never a URL, which is never fetched — then sniff, encrypt and
   * upload each, and only then answer with the references.
   *
   * Shaped as a {@link BackendResult} so everything around a call — the auth
   * and quota withdrawals, the log, the seal — is the same for every kind.
   */
  async #runImageKind(
    job: ClaimedJob,
    route: ResolvedRoute,
    backend: Backend,
    context: {
      community: boolean;
      limits: LoadedConfig["config"];
      signal: AbortSignal;
      deadlineAt: number;
      madeImages: (refs: readonly BlobRef[]) => void;
    },
  ): Promise<BackendResult> {
    const started = this.#now();
    const refused = (
      code: "image-refused" | "backend-error",
      message: string,
    ): BackendResult => ({
      ok: false,
      code,
      message,
      durationMs: this.#now() - started,
    });
    const { community, limits } = context;
    const ceiling = community
      ? Math.min(limits.community.maxWallClockMs, limits.limits.maxWallClockMs)
      : limits.limits.maxWallClockMs;
    const timeoutMs = Math.max(
      1,
      Math.min(ceiling, context.deadlineAt - this.#now()),
    );
    const transport = this.#blobTransport(job, context.signal);
    await this.#ensureLocalServer(route, backend);

    if (job.kind === "llm.vision") {
      if (backend.readImages === undefined) {
        return refused("backend-error", `${backend.id} cannot read images`);
      }
      const payload = job.payload as VisionPayload;
      let opened;
      try {
        opened = await openInputImages({
          refs: visionImages(payload),
          jobId: job.id,
          transport,
        });
      } catch (error) {
        return refused(
          "backend-error",
          `could not fetch the job's images (${error instanceof Error ? error.message : "unknown error"})`,
        );
      }
      if (!opened.ok) return refused("image-refused", opened.message);
      return backend.readImages({
        messages: visionTurns(payload, opened.images),
        model: route.model,
        timeoutMs,
        maxOutputBytes: community
          ? Math.min(
              limits.community.maxOutputBytes,
              limits.limits.maxOutputBytes,
            )
          : limits.limits.maxOutputBytes,
        signal: context.signal,
      });
    }

    if (backend.makeImages === undefined) {
      return refused("backend-error", `${backend.id} cannot make images`);
    }
    const payload = job.payload as ImagePayload;
    const settings = this.#options.loaded.config.services[route.service]
      ?.images ?? { sizes: undefined, maxImagesPerJob: 1 };
    const count = Math.min(payload.count ?? 1, settings.maxImagesPerJob);
    const sizes = settings.sizes ?? {
      square: "1024x1024",
      portrait: "1024x1536",
      landscape: "1536x1024",
    };
    const made = await backend.makeImages({
      prompt: payload.prompt,
      model: route.model,
      size: sizes[payload.aspect ?? "square"],
      count,
      timeoutMs,
      maxOutputBytes: probeOutputCap(count),
      signal: context.signal,
    });
    if (!made.ok) return made;
    /* A backend that made more than it was asked for does not get to send
       them all: the owner's count is the ceiling. */
    let stored;
    try {
      stored = await storeOutputImages({
        images: made.images.slice(0, count),
        jobId: job.id,
        transport,
      });
    } catch (error) {
      return refused(
        "backend-error",
        `could not upload the images (${error instanceof Error ? error.message : "unknown error"})`,
      );
    }
    if (!stored.ok) return refused("backend-error", stored.message);
    context.madeImages(stored.refs);
    return {
      ok: true,
      text: made.text,
      durationMs: this.#now() - started,
    };
  }

  /** The upstream's blob endpoints, under this job's lease (§2). */
  #blobTransport(job: ClaimedJob, signal: AbortSignal): BlobTransport {
    const client = this.#options.client;
    const lease = {
      runnerId: this.#options.runnerId,
      jobId: job.id,
      leaseId: job.lease.id,
    };
    return {
      url: async (blob) => (await client.blobUrl({ ...lease, blob })).url,
      get: (url, size) => client.getBlob(url, size, signal),
      slot: async (bytes) => {
        const slot = await client.blobSlot({ ...lease, bytes });
        return { blob: slot.blob, url: slot.url };
      },
      put: (url, object) => client.putBlob(url, object, signal),
    };
  }

  async #ensureLocalServer(
    route: ResolvedRoute,
    backend: Backend,
  ): Promise<void> {
    const spawnServer = this.#options.spawnServer;
    if (spawnServer === undefined) return;
    if (route.backendClass !== "http") return;
    const baseUrl =
      this.#options.loaded.config.services[route.service]?.baseUrl;
    if (baseUrl === undefined) return;
    await ensureLocalServer({
      id: route.backendId,
      baseUrl,
      answers: async () => (await backend.health()).healthy,
      spawn: (command) => {
        spawnServer(command);
      },
      wait: (ms) => new Promise((wake) => setTimeout(wake, ms)),
      report: (line) => {
        this.#options.onEvent?.({ type: "local-server", detail: line });
      },
    });
  }

  /**
   * Run one job, and report HOW it ran as well as what it produced — B064
   * step 4.
   *
   * This returned a bare `JobOutcome`, so everything the caller needed for
   * {@link RunMetadata} had to be reconstructed or invented at the seal —
   * and `durationMs` was invented, as the literal `0`, on every result the
   * site has ever received. The signed account of how a job was produced
   * said each one took no time at all.
   *
   * Returning the metadata with the outcome is what makes the stop reason
   * reachable at the seal, and fixing the duration falls out of the same
   * plumbing rather than being a second change.
   */
  async runJob(job: ClaimedJob): Promise<RanJob> {
    const route = this.#routeFor(job.kind, job.service);
    if (!route) {
      return {
        outcome: {
          outcome: "error",
          code: "no-capability",
          message: "this device has no route for that job kind",
          /* Not retryable, and not from the class table: this is the runner's
             own refusal rather than a backend failure. A device with no route
             for a kind will not grow one by being asked again. */
          retryable: false,
        },
        /* No route, so no backend, so nothing to say about how it ran. The
           caller falls back to what it knows about the job itself. */
      };
    }

    const controller = new AbortController();
    this.#active.set(job.lease.id, {
      controller,
      jobId: job.id,
      site: job.site,
    });

    /**
     * The `try` starts HERE, not after the ingress write — B021.
     *
     * Its only job is the `finally` that releases the slot, and it used to
     * begin **after** `recordPrompt` and `budgets.record`. Both are awaited
     * writes and both can throw — a full disk, a permission change, a corrupt
     * ledger — and a throw between the `set` above and the old `try` left the
     * entry in `#active` **for ever**.
     *
     * That is not a leaked object, it is a leaked concurrency slot:
     * `free = concurrency - #active.size`, so at the default of 2 two such
     * failures make the daemon claim nothing again, permanently, while
     * `activeJobs: 2` and the status screen both report work in progress.
     * **The device goes quiet and every surface says it is busy.**
     *
     * There is no `catch`, so moving the boundary changes no error handling
     * at all — the throw still propagates. It only guarantees the slot is
     * given back on the way out.
     */
    try {
      const prompt = composePrompt(job);
      const community = job.owner !== this.#options.owner;
      const limits = this.#options.loaded.config;

      await this.#options.ingress.recordPrompt({
        at: this.#now(),
        origin: this.#options.client.origin,
        jobId: job.id,
        ...(job.site === undefined ? {} : { site: job.site }),
        kind: job.kind,
        audience: job.audience,
        owner: job.owner,
        backendId: route.backendId,
        backendClass: route.backendClass,
        model: route.model,
        prompt,
      });

      if (community && this.#countsTowardJobCaps(job, route)) {
        await this.#options.budgets.record(this.#now());
      }

      const backend = this.#backendFor(route);
      /**
       * Start the local server if this job needs one — B050.
       *
       * Here rather than at start-up, which is the whole ruling: nothing is
       * pre-warmed, and a server nobody is asking anything of stays off.
       * First-job latency pays the load, and the job's own deadline bounds
       * it. Costs nothing on the paths it cannot help — see the guard.
       */
      /**
       * The guard, and it sits BEFORE the server is started or asked — B080.
       *
       * After this line the model is being loaded, and nothing downstream can
       * take that back. The refusal is shaped like a backend failure because
       * that is what it is from every reader's point of view: the job did not
       * run, and the reason belongs to this machine.
       */
      const gate = await this.#memoryDecision(route, job.id);
      const refusedForMemory = gate !== undefined && !gate.admit;
      /* Set by an `llm.image` run once its images are uploaded. */
      let outputImages: readonly BlobRef[] | undefined;
      /* `llm.tools` runs as a loop of turns rather than one call — byollm_012
         §7. Everything around it is the same: the memory gate before, the
         outcome, the log and the seal after. */
      const toolRun =
        job.kind === "llm.tools" && !refusedForMemory
          ? await this.#runTools(job, route, backend, prompt, {
              community,
              limits,
              signal: controller.signal,
              deadlineAt: job.deadlineAt ?? Number.POSITIVE_INFINITY,
            })
          : undefined;
      const result: BackendResult =
        gate !== undefined && !gate.admit
          ? {
              ok: false,
              code: "insufficient-memory",
              message: gate.why,
              durationMs: 0,
            }
          : toolRun !== undefined
            ? toolRun.result
            : job.kind === "llm.vision" || job.kind === "llm.image"
              ? await this.#runImageKind(job, route, backend, {
                  community,
                  limits,
                  signal: controller.signal,
                  deadlineAt: job.deadlineAt ?? Number.POSITIVE_INFINITY,
                  madeImages: (refs) => {
                    outputImages = refs;
                  },
                })
              : await this.#runOnBackend(route, backend, prompt, {
                  community,
                  limits,
                  signal: controller.signal,
                  /* Absent means unclamped, which is what happened before
                     B199. The stub always carries it, so on the real path it
                     is set. */
                  deadlineAt: job.deadlineAt ?? Number.POSITIVE_INFINITY,
                });

      /**
       * A service that cannot authenticate stops being advertised, after one
       * job — ruled 2026-08-25.
       *
       * The free half of closing healthy-but-every-job-fails. The paid half is
       * a canary at start; this costs nothing and catches the case the canary
       * cannot: credentials that expire while the daemon is running.
       *
       * One failure, not a streak. A backend that says "not signed in" is not
       * flaky — it is telling us a fact that will hold until somebody logs in,
       * and every further job spent confirming it is somebody's work refused
       * for a reason we already knew.
       */
      if (!result.ok && result.code === "unauthorized") {
        this.#unauthenticated.add(route.service);
        /* Written, like every other change — S-2's second half, 2026-09-04.
           This path never got the treatment the quota path did, so a mid-run
           sign-out was invisible to `byollm status`: the surface said the
           service was answering while every job it took was refused. */
        /* Spread over what is already there, so the backend's `signIn`
           remedy survives — tick-1 rider. Replacing the whole report drops
           the one field that tells the owner what to run, on the state whose
           entire purpose is to tell them what to run. */
        const withdrawn = this.#noteServiceState(route.service, {
          ...this.serviceStates.get(route.service),
          state: {
            kind: "signed-out",
            detail: result.message,
          },
        });
        this.#withdrawnReport.set(route.service, withdrawn);
        this.#options.onEvent?.({
          type: "service-not-signed-in",
          service: route.service,
          detail: result.message,
        });
      }

      /**
       * A job the CLI refused for its model withdraws its service — #11174
       * part 5 B and line (b).
       *
       * Before this it was `backend-error`: the runner forgot its probe, the
       * next probe was `--version`, which a retired model passes, and the
       * service was advertised again — so every job for that model failed
       * until a restart. Now it leaves the capabilities at the next
       * heartbeat, the hub's Default steps down a level, and the check call
       * asks again each minute.
       *
       * Only on a backend with a check to ask with. A local or metered
       * server has none, and a check there can load a model or cost money,
       * so its `model-not-found` stays what it was.
       */
      if (
        !result.ok &&
        result.code === "model-not-found" &&
        backend.canary !== undefined
      ) {
        this.#withdrawUnanswered(route.service, route.model, result.message, {
          ...(backend.signIn === undefined ? {} : { signIn: backend.signIn }),
        });
      }

      /**
       * A service out of quota stops being advertised, after one job — 019
       * §3.2.
       *
       * The same one-failure rule the auth path states, for the same reason:
       * a CLI reporting a quota block is not flaky, it is telling us a fact
       * that will hold until a clock says otherwise, and every further job
       * spent rediscovering it is somebody's work refused for a reason we
       * already knew.
       *
       * Withdrawing is what lets the site fail fast. Left advertised, the
       * next job is claimed by this device, fails the same way, and the site
       * learns nothing until the job's TTL expires — which is the slow path
       * this whole change exists to close.
       */
      if (!result.ok && result.code === "quota-exhausted") {
        this.#blocked.set(route.service, result.until);
        const report = this.#noteServiceState(route.service, {
          ...this.serviceStates.get(route.service),
          state: {
            kind: "blocked",
            detail: result.message,
            ...(result.until === undefined ? {} : { until: result.until }),
          },
        });
        this.#blockedReport.set(route.service, report);
        this.#options.onEvent?.({
          type: "service-out-of-quota",
          service: route.service,
          ...(result.until === undefined ? {} : { until: result.until }),
        });
      }

      const outcome: JobOutcome | ImageJobOutcome = result.ok
        ? outputImages !== undefined
          ? { outcome: "ok", text: result.text, images: [...outputImages] }
          : { outcome: "ok", text: result.text }
        : result.code === "canceled"
          ? { outcome: "canceled" }
          : /**
             * The class, never the text — a8137b5.
             *
             * `result.message` is the CLI's own words and stays with the
             * owner: the event above, the ingress log below, `byollm status`
             * and Your Devices. It does not travel, for two reasons.
             *
             * It quotes the owner's machine — paths, usernames, config
             * locations, account emails all live in CLI errors, and a
             * stranger's page is not where those go.
             *
             * And it names the service. "the claude CLI is not signed in"
             * tells a site which model answered, which is the one thing the
             * disclosure fence exists to prevent — arriving through the error
             * path because nobody was watching the error path. Every message
             * named its backend, so every failure leaked what every success
             * is careful to hide.
             *
             * `retryable` comes from the class, not from this result —
             * ruled 2026-09-04. Taking it from the backend let one path
             * inside `service_unavailable` report `true` and made the pair
             * readable as "rate-limited". A flag a site can read is a channel
             * whether or not anybody meant it as one.
             */
            {
              outcome: "error",
              ...outcomeForSite(result.code),
            };

      if (!result.ok) {
        /**
         * A job-time failure is a better probe than the probe — B198.
         *
         * The polling loop reuses a capability set for
         * {@link DETECT_INTERVAL_MS}, and this is what bounds how wrong that
         * set may be. A service that just failed a real call has answered the
         * question `--version` was being asked 17,000 times a day to guess at,
         * and answered it with the only evidence that counts.
         *
         * Unconditional on the failure KIND, deliberately. Classifying which
         * codes mean "this service is unusable" is a judgement that would be
         * wrong about the next code somebody adds, and the cost of being wrong
         * in this direction is one extra probe.
         */
        this.#forgetProbe();
      }

      await this.#options.ingress.recordOutcome({
        at: this.#now(),
        jobId: job.id,
        ...(job.site === undefined ? {} : { site: job.site }),
        outcome: outcome.outcome,
        durationMs: result.durationMs,
        /* The split, carried with the total — B195. Spread so a result with
           neither writes neither, rather than two zeroes nobody measured. */
        ...(result.timing ?? {}),
        outputChars: result.ok ? result.text.length : 0,
        ...(result.ok ? {} : { detail: result.message }),
        /**
         * Why generation stopped — B064 step 3, and the first production
         * reader `stopReasonOf` has ever had.
         *
         * Detection shipped in .86 and nothing called it, so the daemon knew
         * an answer had been cut off and no surface said so. This is the
         * owner's own log on the owner's own machine: no wire change, and it
         * works for every site already in the field.
         *
         * Read through `stopReasonOf` rather than off `result.stop`, which
         * is the whole point of that function — an adapter that was never
         * taught to report one must not be mistaken for a model that ran to
         * completion.
         */
        ...(result.ok
          ? {
              stop: stopReasonOf(result),
              /* B105: `unknown` from an adapter that cannot read a signal and
                 `unknown` from one whose answer we did not recognise are
                 different facts, and only the adapter's declaration tells
                 them apart. */
              stopKind: backend.stopReasons.kind,
            }
          : {}),
      });

      // Community work on a metered backend spends the owner's money, so it
      // goes on the ledger the ceiling is checked against. Own work is not
      // counted: their machine, their key, their call.
      /* A tool job's later turns are model work like its first — byollm_012
         §8: "the daily budgets count every turn, not every job". The first
         was recorded at the start, with every job's. */
      if (
        toolRun !== undefined &&
        community &&
        this.#countsTowardJobCaps(job, route)
      ) {
        for (let turn = 1; turn < toolRun.turns; turn += 1) {
          await this.#options.budgets.record(this.#now());
        }
      }

      if (community && route.cost === "metered") {
        await this.#options.spend.record(
          route.service,
          estimateCents(
            /* Every turn re-sends the conversation so far, and that is what
               the provider bills. */
            toolRun?.inputChars ?? prompt.length,
            result.ok ? result.text.length : 0,
            route.spendCentsPerMillionTokens,
          ),
          this.#now(),
        );
      }

      this.#completed += 1;
      this.#options.onEvent?.({
        type: "finished",
        jobId: job.id,
        outcome: outcome.outcome,
        durationMs: result.durationMs,
        /* The split, carried with the total — B195. Spread so a result with
           neither writes neither, rather than two zeroes nobody measured. */
        ...(result.timing ?? {}),
      });
      return {
        outcome,
        ran: {
          model: route.model,
          backendClass: route.backendClass,
          /* The measured one. This was the literal `0` at the seal — see
             `runJob`'s note. */
          durationMs: result.durationMs,
          /* How many calls, and how each ended — on `llm.tools` only (§3). */
          ...(job.kind === "llm.tools"
            ? toolRun === undefined
              ? NO_TOOL_CALLS
              : {
                  toolCalls: toolRun.toolCalls,
                  toolOutcomes: toolRun.toolOutcomes,
                }
            : {}),
          /**
           * **`result.timing` is NOT sealed — B304, and it was for months.**
           *
           * B195 added `...(result.timing ?? {})` here beside the same spread
           * on the two local events, and `RunMetadata` is `.strict()` with
           * five keys, none of them `spawnMs` or `firstOutputMs`. So every
           * result from a PROCESS backend sealed an object the protocol
           * refuses: `openSealedOutcome` at the site returns null, the caller
           * drops it, and the page says "still going" until the person gives
           * up. Todd's claude-cli jobs completed in 4–9 seconds on two devices
           * and never displayed; qwen over `openai-http` did, because only
           * `process-backend.ts` attaches a timing split.
           *
           * The two events keep it, and that is the point: the split is an
           * OWNER's fact. `spawnMs` and `firstOutputMs` say where the time
           * went on somebody's own machine — what `byollm status` exists to
           * answer, and what a site is neither owed nor able to use. The same
           * argument `stopReported` makes below about this same seal: same
           * project, opposite requirements.
           */
          /**
           * Only on `ok`, because a failed call has no generation to have
           * ended, and both facts because `unknown` is two of them — an
           * adapter that cannot report, and one whose word we do not map.
           */
          ...(result.ok
            ? {
                stop: stopReasonOf(result),
                /**
                 * Three kinds narrowed to one boolean — B107, and the reason
                 * belongs here because this is where the narrowing happens.
                 *
                 * `stopReasons.kind` is `declared`, `unavailable` or
                 * `unverified`, and the wire carries a boolean. That is not a
                 * loss, because **the two falsy kinds are the same fact to a
                 * SITE**: either way no stop signal is coming, and there is
                 * nothing a requester could do differently for one over the
                 * other.
                 *
                 * The distinction they hold — *"we looked and there is
                 * nothing"* versus *"nobody looked"* — is an OWNER's fact. It
                 * decides what `byollm status` tells somebody to go and check
                 * on their own machine, and telling a site to go and check an
                 * adapter it does not run would be advice about somebody
                 * else's inventory.
                 *
                 * **Same project, opposite requirements** — the rule
                 * `REFUSAL_TEXT` is written under, one field over.
                 */
                stopReported: backend.stopReasons.kind === "declared",
              }
            : {}),
        },
      };
    } finally {
      this.#active.delete(job.lease.id);
      /* A slot is free, so the loop should not wait out its rung — B212.
         After the delete, so the tick this wakes sees the capacity. */
      this.#wakeNow();
    }
  }

  /**
   * Abort one grant's in-flight backend call ({@link MUSTS.CANCEL_HONORED}).
   *
   * By lease, because that is what a cancel names — V1-3. Cancelling by job
   * id aborted whichever job this daemon happened to have filed under that
   * name, which for two sites that chose the same id is a coin flip: one
   * site's cancel stopped another site's work and left its own running.
   */
  cancelLease(leaseId: string): void {
    this.#active.get(leaseId)?.controller.abort();
  }

  /** Abort everything — revocation, or shutdown. */
  cancelAll(): void {
    for (const { controller } of this.#active.values()) controller.abort();
  }

  /**
   * Run until stopped.
   *
   * Resumable and idempotent by job id: a daemon that dies mid-job loses
   * nothing, because the server reclaims the lease and offers the job again.
   */
  async run(signal: AbortSignal): Promise<void> {
    const heartbeatMs = this.#options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    /** Which rung of {@link POLL_LADDER} the next sleep uses — B212. */
    let step = 0;

    while (!signal.aborted && !this.#stopped) {
      try {
        const claimed = await this.tick();
        step = nextRung(step, claimed);
        this.#lastError = undefined;
      } catch (error) {
        this.#lastError =
          error instanceof Error ? error.message : "unknown error";
        this.#options.onEvent?.({
          type: "error",
          message: this.#lastError,
        });
        if (this.#revoked) return;
        const backoff =
          error instanceof ClientError && error.retryAfter !== undefined
            ? error.retryAfter * 1000
            : heartbeatMs;
        /* The error path keeps its own backoff and does NOT touch the rung —
           B212 note 2. A tick that threw is not a tick that took work, and
           resetting to the fast end here is how a claim→fail→claim spin would
           get built: the server's retry-after is the guard, and this must not
           out-poll it. */
        await sleep(backoff, signal);
        continue;
      }
      /* The ladder's own clock — B212. A wake (a job finished and freed a
         slot) ends this sleep early, so a chat's next message is picked up
         now rather than on the next rung. */
      const wake = new AbortController();
      this.#wake = wake;
      try {
        await sleep(
          this.#pollDelay(step, heartbeatMs),
          AbortSignal.any([signal, wake.signal]),
        );
      } finally {
        this.#wake = undefined;
      }
    }
  }

  #pollDelay(step: number, heartbeatMs: number): number {
    return pollDelay(step, heartbeatMs);
  }

  /**
   * A slot came free, so stop waiting — B212's chat win.
   *
   * Called when a job leaves `#active`. Without it a back-to-back message
   * waits out whatever rung the ladder is on, which on an idle device is the
   * full interval — the thing this row exists to remove.
   *
   * Safe to call when nothing is sleeping: the controller is cleared by the
   * sleeper itself, and aborting a spent one does nothing.
   */
  #wakeNow(): void {
    this.#wake?.abort();
  }

  /**
   * Record a service's state, and tell whoever writes the file — S-2.
   *
   * One door, because the bug was two doors and only one of them wrote. The
   * quota path wrote on block and not on lift; the sign-out path never wrote
   * at all. Both are changes `byollm status` would report differently, and
   * status is a different process whose only source is that file.
   */
  #noteServiceState(service: string, report: ServiceReport): ServiceReport {
    this.serviceStates.set(service, report);
    this.#writeServiceStates();
    return report;
  }

  /**
   * Hand the current map to whoever persists it.
   *
   * Not awaited, and the rejection is swallowed on purpose: a job must not
   * fail — nor the runner die on an unhandled rejection — because a status
   * note could not be written. The note is evidence about the job, not part
   * of it.
   */
  #writeServiceStates(): void {
    /*
     * Only when it actually moved.
     *
     * This is called at the end of every detection pass as well as on each
     * change, because `byollm run` wired the callback and never wrote a
     * first time — so a daemon that started, probed, and sat there left
     * `status` reading whatever the last `connect` had said, which on a
     * machine that has since signed out is a stale reassurance.
     *
     * Passes are far more frequent than changes, so the comparison is what
     * keeps this from being a small write every heartbeat forever.
     */
    const now = JSON.stringify([...this.serviceStates]);
    if (now === this.#lastWritten) return;
    const noted = this.#options.onServiceStates?.(this.serviceStates);
    if (noted === undefined) {
      this.#lastWritten = now;
      return;
    }
    /*
     * Marked written only once it was — tick-1 rider.
     *
     * Recording the attempt rather than the success made a failed write
     * permanent: the comparison would match on every later pass and never try
     * again, so one unwritable moment left `status` reading a state the
     * daemon had long since left. A retry costs one file write on the next
     * heartbeat; not retrying costs the truth until a restart.
     */
    void noted.then(
      () => {
        this.#lastWritten = now;
      },
      () => {
        this.#lastWritten = undefined;
      },
    );
  }

  /**
   * Note a refusal that means the relationship is over.
   *
   * The **only** way this daemon learns it was revoked — V1-2. It used to
   * infer revocation from an empty site set, which made a control-plane
   * glitch indistinguishable from somebody's decision and cost the machine
   * its pinned keys. An upstream that means "stop" says so with a code.
   *
   * Handled here rather than only in {@link Runner.run} because `tick` is
   * what tests and embedders call: a rule that only holds when the loop is
   * driving it is a rule with a shape somebody will step around.
   */
  #revokedBy(error: unknown): boolean {
    if (!(error instanceof ClientError) || error.kind !== "revoked") {
      return false;
    }
    this.#revoked = true;
    this.#stopped = true;
    this.cancelAll();
    /**
     * Written down, because every surface that will be asked about this is a
     * different process.
     *
     * The runner stops here and the person finds out somewhere else entirely
     * — `byollm status` tomorrow morning, or a failed `install`. Neither can
     * see this object. Not awaited for the reason the caller's handler gives:
     * a file that cannot be written is worth a message rather than taking
     * down a runner that has already stopped.
     */
    void this.#recordHealth().catch(() => {
      // A health file that cannot be written is a diagnostic that failed, not
      // a reason to take down a runner that has already stopped. The surfaces
      // will fall back to saying less rather than saying something wrong.
    });
    this.#options.onEvent?.({ type: "revoked" });
    return true;
  }

  /** One heartbeat-and-claim cycle. Exposed so tests can step deterministically. */
  async tick(): Promise<number> {
    /**
     * The beat, written first and unconditionally — B202.
     *
     * Before `#tick()` rather than after, so a daemon wedged inside a tick
     * still shows the beat it started: the question this file answers is *"is
     * a daemon alive"*, and one that is stuck partway through a cycle is.
     * A record written only on success would go stale for a daemon that is
     * running and struggling, which is `NOT REPORTING`'s job and not this
     * one's.
     *
     * Unawaited and swallowed: liveness must not be able to fail the work it
     * describes.
     */
    void this.#recordBeat().catch(() => {
      /* Already swallowed inside; this satisfies the no-floating-promises rule
         without pretending there is a failure path to handle. */
    });
    try {
      const claimed = await this.#tick();
      // A cycle that completed is the only thing that clears the count. It is
      // written on the transition rather than every beat, so a healthy daemon
      // is not rewriting a file every ten seconds to say nothing changed.
      if (this.#consecutiveFailures > 0) {
        this.#consecutiveFailures = 0;
        await this.#recordHealth();
      }
      return claimed;
    } catch (error) {
      // Revocation is an answer, not a failure. Swallowed once recorded, so
      // that a caller stepping this loop by hand — a test, an embedder, the
      // conformance kit — sees a daemon that has stopped rather than an
      // exception it has to know to interpret. Everything else still throws.
      if (this.#revokedBy(error)) return 0;
      // Counted before it is rethrown. One refusal is noise — a rolling
      // deploy, a dropped connection — and forty in a row is a device that
      // has stopped participating and does not know it. Only a count tells
      // those apart, so something has to keep one.
      this.#consecutiveFailures += 1;
      this.#lastUpstreamError =
        error instanceof Error ? error.message : "unknown error";
      await this.#recordHealth();
      throw error;
    }
  }

  /**
   * Beats are written in order, one at a time — B202.
   *
   * Fire-and-forget keeps liveness off the critical path, and two writes in
   * flight at once can land in either order: the older `rename` completing
   * last leaves the file saying a daemon beat LONGER ago than it did, which is
   * the one direction that matters — a stale-looking beat is what `status`
   * calls death.
   *
   * Found by a test that failed one run in three. **Flakiness is evidence**:
   * beats are ten seconds apart in production, so this would have taken a slow
   * disk and a long time to appear, and then appeared as a device reported
   * dead while serving.
   */
  #beats: Promise<void> = Promise.resolve();

  #recordBeat(): Promise<void> {
    const path = this.#options.heartbeatPath;
    if (path === undefined) return Promise.resolve();
    const at = this.#now();
    this.#beats = this.#beats.then(() =>
      writeHeartbeat(path, {
        at,
        pid: process.pid,
        ...this.#options.heartbeatFrom,
      }),
    );
    return this.#beats;
  }

  async #recordHealth(): Promise<void> {
    const path = this.#options.healthPath;
    if (path === undefined) return;
    await writeHealth(path, {
      at: this.#now(),
      consecutiveFailures: this.#consecutiveFailures,
      ...(this.#lastUpstreamError === undefined
        ? {}
        : { lastError: this.#lastUpstreamError }),
      origin: this.#options.client.origin,
      ...(this.#revoked
        ? {
            revoked: {
              at: this.#now(),
              origin: this.#options.client.origin,
            },
          }
        : {}),
    });
  }

  async #tick(): Promise<number> {
    const { heartbeat, capabilities } = await this.#heartbeat(
      await this.#capabilitiesForTick(),
    );

    this.#noteClockSkew(heartbeat.serverTime);

    // The site set, applied — cloud_008 finding 59.
    //
    // A site that left the set is revoked *for that site*: its pin goes and
    // the others stay. Revocation used to be a boolean that stopped the
    // daemon and dropped its whole pairing, so one site's revocation ended a
    // machine's relationship with every other site it served.
    //
    // A key that *changed* for a site still in the set is refused rather than
    // replaced. The map is keyed by identity key id, so a changed identity
    // arrives as a different entry — this is the encryption key moving under
    // an identity somebody already compared a fingerprint of, which pinning
    // exists to refuse. Amendment A.3.1's rotation is an explicit path, not
    // a silent swap.
    this.#applySites(heartbeat.sites, heartbeat.successions);

    // Announced *after* the set is applied — V1-17. The CLI persists
    // `runner.sites` when it sees this event, so firing it first wrote the
    // previous heartbeat's set to disk: every change reached the file one
    // beat late, and the last change before a shutdown never reached it at
    // all.
    this.#options.onEvent?.({
      type: "heartbeat",
      capabilities: capabilities.length,
    });

    // Nothing will be offered for these, and the reason is not a fault —
    // finding 48. Said once per transition rather than every few seconds: a
    // daemon that repeats itself on a five-second heartbeat is a daemon
    // nobody reads.
    /* Said once per version, not once per beat. The offer arrives on every
       heartbeat until the machine takes it, and a daemon that repeats itself
       on a five-second timer is a daemon nobody reads — the same reasoning
       as the consent line below, which learned it first. */
    if (
      heartbeat.updateTo !== undefined &&
      heartbeat.updateTo !== this.#updateOffered
    ) {
      this.#updateOffered = heartbeat.updateTo;
      this.#options.onEvent?.({
        type: "update-offered",
        version: heartbeat.updateTo,
      });
    }

    const waiting = heartbeat.awaitingConsent.join(",");
    if (waiting !== this.#awaitingConsent) {
      this.#awaitingConsent = waiting;
      if (waiting === "") {
        this.#options.onEvent?.({ type: "consent-resumed" });
      } else {
        this.#options.onEvent?.({
          type: "awaiting-consent",
          sites: [...heartbeat.awaitingConsent],
        });
      }
    }

    // A job the server says we lost must be abandoned, not finished
    // ({@link MUSTS.LEASE_HONORED}).
    for (const grant of heartbeat.lost) this.cancelLease(grant.leaseId);
    for (const grant of heartbeat.cancel) this.cancelLease(grant.leaseId);

    // An empty set is **not** revocation — V1-2.
    //
    // It used to be read as one: the daemon stopped for good, cancelled
    // everything and dropped its pairing, which meant a projection that
    // arrived empty for a moment cost this machine every pin it held. Absence
    // of consent and withdrawal of consent are different facts, and only the
    // second is somebody's decision. Revocation now arrives the one way it
    // can be certain — the upstream refusing the call with `revoked`, handled
    // in the loop above.
    //
    // The leases named above are still abandoned: whether or not consent has
    // ended, work with no route to return to is work that should stop.
    if (Object.keys(heartbeat.sites).length === 0) {
      if (!this.#servingNothing) {
        this.#servingNothing = true;
        this.#options.onEvent?.({ type: "serving-nothing" });
      }
      // And the claim below still goes out. That is the point: asking for
      // work is what tells these two states apart. An upstream that has
      // ended the relationship answers `revoked` and this daemon stops; one
      // that simply has nothing consented answers with no jobs and this
      // daemon keeps its pairing. Inferring either from silence is what V1-2
      // was.
    } else {
      this.#servingNothing = false;
    }

    /* Draining: the running job finishes and nothing new is taken. */
    /* Nothing taken, so the ladder treats it as unproductive — B212. */
    if (this.#draining || capabilities.length === 0) return 0;

    const { concurrency } = this.#options.loaded.config;
    const free = concurrency - this.#active.size;
    if (free <= 0) {
      /**
       * Said once, on the way in — B196.
       *
       * This was a bare `return`. **A device with no free slot claims nothing
       * for as long as the condition lasts, and said nothing at all**, so it
       * was indistinguishable from a device with no work: still paired, still
       * heartbeating, still `online`.
       *
       * It matters more than an idle log line because the slot leak B021 fixed
       * ships in `.89` and boxes install `latest`, which is `.88`. At the
       * default `concurrency: 2`, two failed ingress writes silence a device
       * permanently — and this is the only line that would say so.
       */
      if (!this.#noFreeSlot) {
        this.#noFreeSlot = true;
        this.#options.onEvent?.({
          type: "no-free-slot",
          active: this.#active.size,
          concurrency,
        });
      }
      /* No slot, so nothing was claimed — the ladder must not read a full
         device as a productive tick and poll it harder. B212. */
      return 0;
    }
    if (this.#noFreeSlot) {
      /* The other edge. Without it somebody reads "taking no work" and never
         learns it cleared, which is the same silence pointed the other way. */
      this.#noFreeSlot = false;
      this.#options.onEvent?.({ type: "free-slot-again", free });
    }

    const { jobs } = await this.#options.client.claim({
      runnerId: this.#options.runnerId,
      capabilities,
      max: free,
    });

    // Not awaited: claimed jobs run concurrently up to the owner's limit, and
    // the loop keeps heartbeating so their leases stay alive.
    //
    // The `catch` is load-bearing. Without it, a failure in the background
    // handler — an ingress write that cannot land because the disk is full or
    // the state directory has gone — becomes an unhandled rejection and takes
    // the whole daemon down. The lease lapses instead and the server offers
    // the job again, which is the recovery the protocol is built around.
    for (const job of jobs) {
      void this.#handle(job).catch((error: unknown) => {
        this.#lastError =
          error instanceof Error ? error.message : "unknown error";
        this.#options.onEvent?.({ type: "error", message: this.#lastError });
      });
    }
    /**
     * What the ladder reads — B212.
     *
     * The number CLAIMED, not the number finished: the jobs above are
     * deliberately not awaited, so "productive" has to mean "this device just
     * took work" rather than "this device just delivered". A device that
     * claimed three jobs is exactly the device a fourth is likely to be for.
     */
    return jobs.length;
  }

  /**
   * Has this device already had its turns at this job id — B041.
   *
   * `"go"` records the attempt; `"wait"` and `"poison"` do not, so a job
   * refused inside its backoff does not burn one of its own chances.
   */
  /**
   * The heartbeat, with guard (b) — byollm_021 §Rollout R2.
   *
   * A 0.1.4 upstream parses `Capability.kind` as a closed enum, so one kind it
   * has never heard of refuses the WHOLE heartbeat and the device goes dark
   * for everything. Its refusal names no field — a fixed `400 bad-request` —
   * and a newer upstream's may, but must not be depended on. So this decides
   * by a differential retry and **never by the body**:
   *
   * - refused as a 400 while carrying a kind newer than 0.1.4 — advertised
   *   in `capabilities` or reported in `withheld`, which 0.1.4 parses with
   *   the same closed enum: send the same heartbeat once more with only those
   *   kinds taken out of both;
   * - only if THAT succeeds, remember for the session that this upstream
   *   predates them, keep them off every later heartbeat and claim, and say
   *   so, naming the upstream;
   * - if the retry is refused too, the new kinds were not the cause: report
   *   the original refusal as today, and blame no version.
   *
   * Returns the capabilities actually sent, which are the ones the claim
   * must send too: a claim carries the same matrix and the same enum.
   */
  async #heartbeat(all: readonly Capability[]): Promise<{
    heartbeat: Awaited<ReturnType<ProtocolClient["heartbeat"]>>;
    capabilities: Capability[];
  }> {
    const without = (caps: readonly Capability[]) =>
      caps.filter((capability) => !isAfter014(capability.kind));
    const withheldOf = (dropNew: boolean) =>
      this.#options.loaded.withheld
        .filter((held) => !dropNew || !isAfter014(held.kind))
        .map((held) => ({
          kind: held.kind,
          claimants: held.services.map((service) => ({
            service,
            offer:
              this.#options.loaded.config.services[service]?.offer ?? "private",
          })),
        }));
    /* Read here, after this tick's detection pass, so an entry leaves on
       the same pass that advertises the service again. */
    const pausedNow: PausedService[] = this.#upstreamRefusesPaused
      ? []
      : pausedOf(this.#blocked);
    const send = (
      caps: readonly Capability[],
      dropNew: boolean,
      paused: readonly PausedService[] = pausedNow,
    ) =>
      this.#options.client.heartbeat({
        runnerId: this.#options.runnerId,
        daemonVersion: this.#options.daemonVersion,
        capabilities: caps,
        // What this device could serve and is not, so the surfaces that must
        // explain a missing kind are not all on this machine. The hub decides
        // who is told what; the device only reports.
        withheld: withheldOf(dropNew),
        // What this device has stopped offering until a clock says so, for
        // its owner's eyes — a word and a time, never the CLI's sentence.
        paused,
        activeLeases: [...this.#active.entries()].map(([leaseId, held]) => ({
          jobId: held.jobId,
          leaseId,
        })),
      });

    const predates = this.#upstreamPredates;
    const capabilities = predates ? without(all) : [...all];
    try {
      return { heartbeat: await send(capabilities, predates), capabilities };
    } catch (refused) {
      if (!(refused instanceof ClientError) || refused.status !== 400) {
        throw refused;
      }
      /* Guard (c), #10825: `paused` first. Every upstream built before it
         parses the heartbeat strictly and refuses the key whole, and the
         field is the one thing on this heartbeat that is new for 0.1.5 to
         0.1.7 as well as for 0.1.4. Retried without it; only if THAT is
         accepted is the upstream named as the cause. */
      if (pausedNow.length > 0) {
        try {
          const heartbeat = await send(capabilities, predates, []);
          this.#notePausedRefused(pausedNow);
          return { heartbeat, capabilities };
        } catch {
          /* Not the only cause, or not the cause. Guard (b) below sends
             without it too, since an upstream that predates the kinds
             predates this as well. */
        }
      }
      /* Newer kinds in EITHER list. A 0.1.4 upstream parses
         `WithheldKind.kind` with the same closed enum as `Capability.kind`,
         so `llm.tools` withheld for want of a default, on a model that failed
         the probe, refuses the heartbeat as surely as one advertised (Owl,
         #55998). Deciding from capabilities alone left that device dark. */
      const newerHeld = this.#options.loaded.withheld.filter((held) =>
        isAfter014(held.kind),
      );
      const newer = [
        ...capabilities
          .filter((c) => isAfter014(c.kind))
          .map((c) => ({ kind: c.kind, services: [c.service] })),
        ...newerHeld.map((held) => ({
          kind: held.kind,
          services: [...held.services],
        })),
      ];
      if (predates || newer.length === 0) {
        throw refused;
      }
      const retried = without(capabilities);
      let heartbeat: Awaited<ReturnType<ProtocolClient["heartbeat"]>>;
      try {
        heartbeat = await send(retried, true, []);
      } catch {
        /* Refused without them too, so they were not why. The first refusal
           is the one that describes this heartbeat. */
        throw refused;
      }
      this.#upstreamPredates = true;
      /* An upstream that predates the 0.1.5 kinds predates `paused` too —
         it is newer than they are. */
      if (pausedNow.length > 0) this.#notePausedRefused(pausedNow);
      const kinds = [...new Set(newer.map((c) => c.kind))];
      const services = [...new Set(newer.flatMap((c) => c.services))];
      this.#options.onEvent?.({
        type: "upstream-predates-kinds",
        upstream: this.#options.client.origin,
        kinds,
        services,
        message: predatesMessage({
          upstream: this.#options.client.origin,
          kinds,
          services,
        }),
      });
      return { heartbeat, capabilities: retried };
    }
  }

  /** Guard (b)'s memory: this session's upstream refuses the newer kinds. */
  #upstreamPredates = false;

  /** Guard (c)'s memory: this session's upstream refuses `paused`. */
  #upstreamRefusesPaused = false;

  #notePausedRefused(paused: readonly PausedService[]): void {
    this.#upstreamRefusesPaused = true;
    this.#options.onEvent?.({
      type: "upstream-predates-paused",
      upstream: this.#options.client.origin,
      services: paused.map((entry) => entry.service),
    });
  }

  #attemptVerdict(key: string): "go" | "wait" | "poison" {
    /* Pruned here because this is the only place that learns time has
       passed for these entries — the same reasoning as the give-up map, and
       the same reason a timer would be the wrong instrument. */
    for (const [id, entry] of this.#attempts) {
      if (this.#now() - entry.at > ATTEMPT_TTL_MS) this.#attempts.delete(id);
    }

    const seen = this.#attempts.get(key);
    if (seen === undefined) {
      this.#attempts.set(key, { attempts: 1, at: this.#now() });
      return "go";
    }
    if (seen.attempts >= MAX_JOB_ATTEMPTS) return "poison";
    if (this.#now() - seen.at < ATTEMPT_BACKOFF_MS) return "wait";
    this.#attempts.set(key, {
      attempts: seen.attempts + 1,
      at: this.#now(),
    });
    return "go";
  }

  /**
   * This job reached an end, so its attempt history stops mattering — B041.
   *
   * Called wherever the job leaves this device for good. Forgetting on
   * success is what keeps the breaker a breaker rather than a lifetime quota
   * on a job id: a site that legitimately re-runs the same id after a
   * completed job should not find this device counting from two.
   */
  #jobSettled(job: { id: string; site?: string }): void {
    this.#attempts.delete(jobKey(job));
  }

  async #handle(job: ClaimedStub): Promise<void> {
    this.#options.onEvent?.({
      type: "claimed",
      jobId: job.id,
      kind: job.kind,
    });
    /**
     * On the device's own record before anything below can stall — #9547.
     *
     * A job that wedges between here and its prompt line otherwise leaves
     * nothing for `byollm logs --job` to find. Not awaited: the log orders
     * its own writes, so this still lands before the prompt line, and the
     * job does not wait on a disk to take its slot. A write that fails is
     * said, like any other, and the job goes on — the claim line is a
     * convenience for the reader; the prompt line is the meter.
     */
    void this.#options.ingress
      .recordClaim({
        at: this.#now(),
        jobId: job.id,
        site: job.site,
        kind: job.kind,
        audience: job.audience,
      })
      .catch((error: unknown) => {
        this.#options.onEvent?.({
          type: "error",
          message: `could not log the claim of ${job.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        });
      });

    /**
     * The circuit breaker, before anything else looks at this job — B041.
     *
     * First, so that it covers every way the work below can fail to produce
     * a result. A breaker placed after the interesting code protects against
     * the failures somebody already thought of, which are exactly the ones
     * that already have remedies.
     */
    const verdict = this.#attemptVerdict(jobKey(job));
    if (verdict === "wait") {
      /* Not worked and NOT released: the lease lapses and the hub offers it
         again later, which is the spacing. Releasing would need a reason
         code, and none of the five means "not yet". */
      return;
    }
    if (verdict === "poison") {
      this.#refused += 1;
      await this.#options.ingress.recordOutcome({
        at: this.#now(),
        jobId: job.id,
        site: job.site,
        outcome: "refused",
        detail:
          `this device began this job ${String(MAX_JOB_ATTEMPTS)} times ` +
          `without finishing it`,
      });
      this.#options.onEvent?.({
        type: "refused",
        jobId: job.id,
        reason:
          `began ${String(MAX_JOB_ATTEMPTS)} times without finishing — ` +
          `refusing it rather than taking it again`,
      });
      /* `refused` is what stops the hub re-offering to this device, which is
         what ends the loop. The job is not declared broken for everybody: a
         different device may well complete it, and this one has no standing
         to say otherwise. */
      await this.#safely(() =>
        this.#options.client.release({
          runnerId: this.#options.runnerId,
          leases: [{ jobId: job.id, leaseId: job.lease.id }],
          reason: "refused",
        }),
      );
      this.#jobSettled(job);
      return;
    }

    const admission = this.admit(job);
    if (!admission.ok) {
      /* Refused on this device's own rules, permanently — so the attempt
         history is spent bookkeeping about a job that will not come back
         (B041). */
      await this.#refuseOnOurOwnRules(job, admission.reason, admission.brake);
      return;
    }

    // Only now, after this daemon has decided it will run the work, does the
    // payload arrive (byollm_009 §6). A daemon that declines on its own
    // allowlist never receives the prompt at all — which was not true when
    // the payload rode along with the claim.
    const fetched = await this.#fetchWhenSealed(job);
    if (!fetched) return;
    if ("over" in fetched) {
      /**
       * The upstream says this job has already finished — refused at once.
       *
       * Not routed through the attempts counter below, which exists for
       * "could not fetch it" and its transient reading. There is no
       * transient reading of `too-late`: the upstream answered, and the
       * answer will be the same in five seconds. Lease-lapsing three times
       * here would be two more claims of work that no longer exists.
       */
      this.#gaveUpFetching.delete(jobKey(job));
      this.#options.onEvent?.({
        type: "error",
        message: `${job.id} is over (${fetched.over})`,
      });
      await this.#safely(() =>
        this.#options.client.release({
          runnerId: this.#options.runnerId,
          leases: [{ jobId: job.id, leaseId: job.lease.id }],
          reason: "refused",
        }),
      );
      return;
    }
    if ("gone" in fetched) {
      /**
       * Terminal *after a few tries*, not on the first — corrected
       * 2026-09-04 after the first fix over-corrected.
       *
       * A bare 404 does not mean what it looks like. When a site takes longer
       * than `AWAITING_PAYLOAD_MS` to seal, the relay requeues the unsealed
       * claim and clears the holder — so this device's next fetch is a 404
       * for a job that is perfectly alive and about to be sealed. Refusing on
       * the first one made a transient slow-seal permanent: on a sole-runner
       * deployment the owner's own request then never ran at all, silently,
       * until its deadline. The loop I removed was loud; this was quiet,
       * which is worse.
       *
       * The relay offers three outcomes and a daemon release can only ask for
       * two of them: `refused` is forever, and any other reason requeues
       * immediately and stays claimable by this device — a spin. The middle
       * ground it actually needs, "ask again later", is `retryAfter`, which
       * only the relay sets.
       *
       * So the middle ground here is to do nothing and let the lease lapse,
       * which is exactly what self-healed for this system's whole life before
       * yesterday. It costs the lease's remaining time and asks for no reason
       * that would be untrue on the wire. Only once a job has done this
       * repeatedly is it treated as genuinely gone.
       */
      /* Forget anything old enough that its job cannot be offered again.
         Done here rather than on a timer: this is the only place that learns
         a give-up happened, and a map nobody prunes is the shape of the
         presence-set leak this project has already fixed once. */
      for (const [id, entry] of this.#gaveUpFetching) {
        if (this.#now() - entry.at > GAVE_UP_TTL_MS) {
          this.#gaveUpFetching.delete(id);
        }
      }
      const seen = this.#gaveUpFetching.get(jobKey(job));
      const attempts = (seen?.attempts ?? 0) + 1;
      this.#gaveUpFetching.set(jobKey(job), { attempts, at: this.#now() });
      this.#options.onEvent?.({
        type: "error",
        message:
          `could not fetch ${job.id} (${fetched.gone}) — attempt ` +
          `${String(attempts)} of ${String(FETCH_ATTEMPTS_BEFORE_GONE)}`,
      });

      if (attempts < FETCH_ATTEMPTS_BEFORE_GONE) {
        // The lease lapses and the relay offers it again. If the site was
        // merely slow, the next claim gets a fresh sealing window.
        return;
      }

      /* Now it is gone. `refused` is what stops the hub re-offering to this
         device, which is what ends the loop — a silent abandon is what made
         it one. */
      this.#gaveUpFetching.delete(jobKey(job));
      this.#jobSettled(job);
      await this.#safely(() =>
        this.#options.client.release({
          runnerId: this.#options.runnerId,
          leases: [{ jobId: job.id, leaseId: job.lease.id }],
          reason: "refused",
        }),
      );
      return;
    }
    // It arrived. Whatever this job did before, it is not a poison job.
    this.#gaveUpFetching.delete(jobKey(job));
    const payload = await this.#openPayload(job, fetched.envelope);

    /**
     * The payload measured, now that there is one to measure — B188.
     *
     * Declared a BLOCKER on 2026-08-27 and then on no board for fifteen days.
     * `open-door-readiness.md` gates it: *"must be fixed before any site opens
     * to untrusted end users."*
     *
     * Measured with `payloadTextLength`, which is the SAME function the site
     * used to derive `sizeClass` in the first place — so the declaration and
     * the audit cannot disagree about what "length" means. Its own docstring
     * already claimed it was *"used by the daemon's community budget check"*,
     * and until now that was a sentence about a call that did not exist.
     *
     * Only for other people's work. The owner's own jobs never reach the
     * community budget, here or at admission.
     */
    // The grant's resolution, carried into the opened job. A relayed job runs
    // on the service the person mapped; a direct one on the owner's default.
    const resolved = job.grant?.service;
    const route = this.#routeFor(job.kind, resolved);

    /**
     * The tools are the ones the person consented to — byollm_012 §4, C035.
     *
     * After the grant's own checks (in `admit`) and before anything reaches a
     * backend. The payload's declarations and limits, canonicalised, must
     * digest to the grant's `toolsDigest`, and its `maxToolCalls` must not
     * exceed the purpose's. Either failure is `tools-not-consented`, and the
     * payload goes no further. On the direct lane there is no grant, so only
     * the budget comparison applies (§4, "The direct lane").
     */
    if (job.kind === "llm.tools") {
      const parsed = ToolsPayload.safeParse(payload);
      const refusal = !parsed.success
        ? `this ${job.site} job's tools payload is malformed`
        : toolsConsentRefusal({
              payload: parsed.data,
              toolsDigest: job.grant?.toolsDigest,
            }) === null
          ? undefined
          : toolsRefusalText("tools-not-consented", {
              site: job.site,
              purpose: job.purpose ?? RESERVED_PURPOSE,
            });
      if (refusal !== undefined) {
        await this.#refuseOnOurOwnRules(job, refusal);
        return;
      }
    }

    if (job.owner !== this.#options.owner) {
      const refusal = this.#withinCommunityBudget(job, payload, route);
      if (refusal !== undefined) {
        await this.#refuseOnOurOwnRules(job, refusal.detail, refusal.refusal);
        return;
      }
    }
    /**
     * Image kinds are held to their schema here, before anything is
     * downloaded — byollm_021 §1–§3.
     *
     * The payload is the site's word about its images: each reference's
     * size, type and dimensions, held to the caps by `BlobRef`. A teammate's
     * are then charged against `community.maxImageBytes` from those declared
     * sizes **before any blob is fetched** (C051), and each download stops
     * at its declared size (C052, `getBlob`). A job over the budget is
     * refused having cost this device the sealed payload and no blob. A job
     * within it can still make this device download more than
     * `maxImageBytes`: each GET is allowed `blobObjectBytes(ref.bytes)`, the
     * plaintext padded to its 256 KiB bucket plus nonce and tag, so the
     * ceiling is `imageDownloadCeiling` — `maxImageBytes + refs ×
     * (BLOB_PADDING_BYTES + 40)`, about 18 MiB for eight images under the
     * 16 MiB default. C051's bound case pins it.
     */
    if (job.kind === "llm.vision" || job.kind === "llm.image") {
      const parsed =
        job.kind === "llm.vision"
          ? VisionPayload.safeParse(payload)
          : ImagePayload.safeParse(payload);
      if (!parsed.success) {
        await this.#refuseOnOurOwnRules(
          job,
          `its ${job.kind} payload is not one this device can run`,
        );
        return;
      }
      if (job.kind === "llm.vision" && job.owner !== this.#options.owner) {
        const over = imageBudgetRefusal(
          visionImages(parsed.data as VisionPayload),
          this.#options.loaded.config.community.maxImageBytes,
        );
        if (over !== undefined) {
          await this.#refuseOnOurOwnRules(job, over, "image-bytes");
          return;
        }
      }
    }
    const { outcome, ran } = await this.runJob({
      ...job,
      payload,
      service: resolved,
    });

    /**
     * It ran — so whatever it did before, it is not poison (B041).
     *
     * Forgetting on a completed run is what keeps this a breaker rather than
     * a lifetime quota on a job id. It mirrors the line above that clears
     * the fetch counter for the same reason and in the same words: whatever
     * this job did before, it is not that any more.
     */
    this.#jobSettled(job);

    // The site's consent ended while this ran — V1-7. There is nothing to
    // seal to: the pin went with the consent, and an answer sealed to a
    // withdrawn site is an answer nobody may read. The lease goes back so the
    // upstream is not left waiting out a grant nobody will finish.
    if (this.#abandoned.delete(job.lease.id)) {
      await this.#safely(() =>
        this.#options.client.release({
          runnerId: this.#options.runnerId,
          leases: [{ jobId: job.id, leaseId: job.lease.id }],
          reason: "revoked",
        }),
      );
      return;
    }

    /**
     * What the run reported, not what this scope could guess — B064 step 4.
     *
     * The fallback is for the one case `runJob` returns no metadata: no route
     * on this device, so no backend, so nothing ran. Everything else — model,
     * class, the measured duration, and now the stop reason — comes from the
     * call that actually happened.
     *
     * `durationMs: 0` used to be unconditional here, so the site's signed
     * account said every job took no time at all.
     */
    const envelope = await this.#sealOutcome(
      job,
      outcome,
      ran ?? {
        model: route?.model ?? "unknown",
        backendClass: route?.backendClass ?? "http",
        durationMs: 0,
        ...(job.kind === "llm.tools" ? NO_TOOL_CALLS : {}),
      },
    );

    await this.#safely(() =>
      this.#options.client.result({
        runnerId: this.#options.runnerId,
        jobId: job.id,
        // The grant this work was done under, not merely who did it. A runner
        // id survives a claim-release-reclaim cycle; a lease id is the thing
        // that ended.
        leaseId: job.lease.id,
        envelope,
        disposition: outcome.outcome,
      }),
    );
  }

  /**
   * Seal a finished outcome back to the site that sent the work.
   *
   * The return leg of {@link ByollmRunner.#openPayload}, and it exists for the
   * same reason: an answer is as sensitive as the prompt that produced it. A
   * relay that is denied one and handed the other has been denied nothing.
   *
   * The signature also does work the payload leg does not need. `RESULT_
   * PROVENANCE` says a result is attributable to a device; until now that
   * rested on the request signature, which covers the request and expires with
   * it. This binds the *outcome itself* to the device's key, so what the app
   * eventually reads carries its own proof of who produced it.
   */
  async #sealOutcome(
    job: ClaimedStub,
    outcome: JobOutcome | ImageJobOutcome,
    ran: RunMetadata | ToolsRan,
  ): Promise<SealedEnvelope> {
    const identity = this.#options.identity;
    if (!identity) {
      // Unreachable in practice, and the reason is load-bearing: `#openPayload`
      // makes the same check before any work runs, so a keyless daemon fails
      // there — having spent nothing — rather than here, having spent a whole
      // job and lost the answer. Anything that moves the fetch after execution
      // turns this branch into wasted compute.
      throw new Error("this daemon has no keys, so it cannot seal a result");
    }
    const keys = await identity.keys();
    /* Per kind (byollm_021 §R1): `toolCalls` and `toolOutcomes` belong on an
       `llm.tools` result and `images` on an `llm.image` one, and each is
       refused on any other. */
    const Sealed = SealedOutcomeFor(job.kind);
    return seal({
      // The outcome **and how it was produced**, as one signed statement —
      // cloud_008 §2.5. Sealing only the outcome would leave the site
      // trusting the envelope for the answer and an unsigned request body for
      // everything about it.
      /**
       * Parsed, not merely `satisfies` — B304.
       *
       * Two extra keys travelled for months under an annotation that reads
       * like a guarantee, and the only thing that noticed was every site
       * dropping the result in silence.
       *
       * `.parse` throws, deliberately. It can only fire when we have already
       * broken the wire contract, and a job that fails loudly on this machine
       * is better than one that succeeds here and hangs forever on somebody
       * else's page — which is exactly the trade B304 turned out to be.
       */
      plaintext: JSON.stringify(Sealed.parse({ outcome, ran })),
      senderKeys: keys,
      // Back to the site that sent it, which is not necessarily the only
      // site this machine serves. Sealing to `sitePinned` would send site B's
      // answer to site A — unopenable there, and readable by nobody, which
      // presents as a job that ran and never came back.
      recipientEncryptionPublic: this.#pinFor(job).encryption,
      context: {
        jobId: job.id,
        senderKeyId: keyId(publicIdentityOf(keys).identity),
        recipientKeyId: keyId(this.#pinFor(job).identity),
        // This runner's clock, not the process's — cloud_008 §31. This was a
        // `Date.now()`, in the one place that stamps a deadline somebody else
        // enforces: a test that moves time moved every other clock here and
        // not this one, so a sealed result carried an expiry from a different
        // timeline than the lease it answered. The retirement window had the
        // same two clocks until it was found the same way; `drain` is the one
        // read left on the process clock, because it waits out real time
        // beside a real sleep.
        deadlineAt: this.#now() + ENVELOPE_MAX_AGE_MS,
        direction: "result",
      },
    });
  }

  /**
   * Collect the payload, waiting if the upstream does not have it yet.
   *
   * On the direct plane this always succeeds first time: the site *is* the
   * upstream, so it seals when asked. Through a relay the two are different
   * parties — the site must be told which device claimed before it can seal to
   * it — and `not-ready` is a normal answer for as long as that takes.
   *
   * Discovered by the skeleton relay, which is the reason it exists: the
   * original claim-then-fetch had no wait here, so the first relayed job was
   * claimed, refused with a 409 the daemon treated as a rejection, and
   * abandoned while still holding a perfectly good lease.
   *
   * Bounded, and by the lease rather than by a retry count: waiting past our
   * own lease means racing whoever gets the job next. Returning `null` gives
   * the job up quietly — the upstream's `awaiting-payload` timer will requeue
   * it, and the stub was never lost.
   */
  /**
   * Wait for the payload, or say the job is over for this device — B038.
   *
   * The stuck-daemon loop, reported live on a real user's Windows machine: a
   * claimed job came back "unknown job", the daemon abandoned it **without
   * releasing the lease**, the hub re-offered it, and the same daemon
   * re-claimed the same id every twenty seconds forever. The log spammed
   * claim, unknown job, reclaim; the device looked wedged while fresh jobs on
   * a live site still ran fine.
   *
   * Both exits leaked. A terminal error threw straight out of `#handle` into
   * the background `catch`, and the give-up-at-deadline path returned `null`
   * into `if (!fetched) return`. Neither released anything, and the comment on
   * that `catch` explains why nobody noticed: letting the lease lapse *is*
   * the recovery the protocol is built around — for a transient failure. For
   * a permanent one it is an invitation to be offered the same job again.
   *
   * So this reports *why* it stopped instead of throwing, and the caller
   * releases. `refused` is the shape the relay already has for exactly this:
   * a permanent decline, which means the job is never offered to this device
   * again. Nothing new on the wire.
   */
  async #fetchWhenSealed(
    job: ClaimedStub,
  ): Promise<
    { envelope: SealedEnvelope } | { gone: string } | { over: string } | null
  > {
    const deadline = Math.min(job.lease.expiresAt, this.#now() + 30_000);
    let delay = 50;
    for (;;) {
      try {
        return await this.#options.client.fetch({
          runnerId: this.#options.runnerId,
          jobId: job.id,
          leaseId: job.lease.id,
        });
      } catch (error) {
        const notReady =
          error instanceof ClientError && error.kind === "not-ready";
        if (!notReady) {
          /*
           * `rejected` is a 400 or a 404: the upstream has no such job for
           * this device. Asking again cannot change that, and this is the
           * exact answer the wedged daemon was throwing away.
           *
           * Anything else — unreachable, server-error, rate-limited — is the
           * network or the hub having a moment, and still throws, because
           * the lease lapsing and the job being offered again is the right
           * recovery for those.
           */
          /**
           * `too-late` is its own outcome, not a `gone` — B038's lesson runs
           * out here.
           *
           * `gone` means "we could not fetch it", which has a transient
           * reading: refusing on the first 404 turned a slow seal into a
           * permanent refusal, so it lease-lapses three times before it
           * refuses. That is right for a 404 and wrong for this. The
           * upstream is not failing to answer — it is answering, and the
           * answer is that the job has ended. Three lease lapses on a
           * finished job is two more claims of work that no longer exists.
           */
          if (error instanceof ClientError && error.kind === "too-late") {
            return { over: error.message };
          }
          if (error instanceof ClientError && error.kind === "rejected") {
            return { gone: error.message };
          }
          throw error;
        }
        if (this.#now() + delay >= deadline) {
          this.#options.onEvent?.({
            type: "error",
            message: `gave up waiting for the payload of ${job.id}`,
          });
          /* Also a release rather than a silent abandon. A plain one would
             leave this job claimable by this device, which the relay's own
             note says re-claims at once and spins — the same wedge with a
             longer period. This device waited its thirty seconds. */
          return { gone: `the payload never arrived for ${job.id}` };
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
        // Backs off, but stays responsive: a site that is merely slow should
        // not cost the whole lease, and one that is gone is not worth polling.
        delay = Math.min(delay * 2, 1_000);
      }
    }
  }

  /**
   * Open work sealed to this machine, or refuse to run it.
   *
   * A failure here is not a job failure to be reported — it is a claim that
   * the work came from the pinned site, which did not hold. Running it anyway
   * would be running whatever an intermediary supplied, on the owner's
   * hardware and their subscription.
   */
  /**
   * Refused on this device's own rules, permanently — extracted for B188.
   *
   * Five steps that have to happen together, and the reason to name them is
   * that there are now two callers: admission, and the payload measurement
   * after the fetch. A second hand-written copy is how two refusals come to
   * differ in which of the five they do — and the one most easily dropped is
   * `release`, whose absence leaves the hub re-offering the job to a device
   * that has already decided against it.
   *
   * `refused` rather than a lapse, because a lapse means "ask me later" and
   * this device's answer will not change.
   */
  async #refuseOnOurOwnRules(
    job: ClaimedStub,
    reason: string,
    /** Which community brake did it, when one did — for `byollm status`. */
    brake?: BudgetRefusal,
  ): Promise<void> {
    this.#jobSettled(job);
    this.#refused += 1;
    await this.#options.ingress.recordOutcome({
      at: this.#now(),
      jobId: job.id,
      site: job.site,
      outcome: "refused",
      detail: reason,
      ...(brake === undefined ? {} : { brake }),
    });
    this.#options.onEvent?.({ type: "refused", jobId: job.id, reason });
    await this.#safely(() =>
      this.#options.client.release({
        runnerId: this.#options.runnerId,
        leases: [{ jobId: job.id, leaseId: job.lease.id }],
        reason: "refused",
      }),
    );
  }

  /**
   * The community budget, asked about the payload that actually arrived — B188.
   *
   * Returns the refusal to give, or `undefined` to proceed.
   *
   * `route` decides only whether the job caps apply
   * ({@link ByollmRunner.#countsTowardJobCaps}); the payload is measured
   * whatever it says.
   *
   * The admission-time call passes `sizeClassFloor(job.sizeClass)`, derived
   * from a class the sender chose, and so refuses only what cannot fit. This
   * passes `payloadTextLength` of the opened payload, which is the same
   * function the site used to derive that class — so a job whose declaration
   * was honest is measured to the same place it declared, and one that lied
   * is caught here. This is the gate; admission is not.
   *
   * The whole `check` is re-run rather than the payload arm alone, because the
   * limits it enforces are one decision: a device that has since hit its
   * hourly cap has the same answer for this job, and splitting the predicate
   * would be a second copy of the rule for the sake of a narrower question.
   */
  #withinCommunityBudget(
    job: ClaimedStub,
    payload: JobPayload,
    route: ResolvedRoute | undefined,
  ): { refusal: BudgetRefusal; detail: string } | undefined {
    const decision = this.#options.budgets.check(
      this.#now(),
      payloadTextLength({
        kind: job.kind,
        payload,
      } as Parameters<typeof payloadTextLength>[0]),
      this.#countsTowardJobCaps(job, route),
    );
    return decision.ok ? undefined : decision;
  }

  async #openPayload(
    job: ClaimedStub,
    envelope: SealedEnvelope,
  ): Promise<JobPayload> {
    const identity = this.#options.identity;
    if (!identity) {
      throw new Error(
        "this daemon has no keys, so it cannot open work sealed to it",
      );
    }
    const keys = await identity.keys();

    // Which site's key opens this, decided by the stub — Amendment A §A.3
    // makes `stub.site` a key id precisely so this is a lookup the daemon can
    // do without asking anybody.
    const pinned = this.#pinFor(job);
    const pinnedKeyId = keyId(pinned.identity);

    // What the envelope *claims* about its sender, checked against what the
    // stub *says* about its site, before any crypto — cloud_009 §4.2.
    //
    // The relay hands over both, and it is the party that would benefit from
    // them disagreeing: a stub naming a site this machine trusts, wrapped
    // around a payload from somewhere else. `open` below refuses that too,
    // because the signature will not verify against the pinned key — which is
    // exactly why this check has to exist separately and say something
    // different. A refusal that reads "the payload did not verify" sends
    // whoever is debugging it to the crypto, and the fault is in the routing.
    //
    // Neither value is trusted: `senderKeyId` is inside the signature, so a
    // relay that edits it to match only moves the failure back to `open`.
    if (envelope.senderKeyId !== job.site) {
      throw new Error(
        `refusing job ${job.id}: the stub names site ${job.site}, but the ` +
          `payload declares it was sealed by ${envelope.senderKeyId}`,
      );
    }

    const opened = await open({
      envelope,
      recipientKeys: keys,
      senderIdentityPublic: pinned.identity,
      expected: {
        jobId: job.id,
        senderKeyId: pinnedKeyId,
        recipientKeyId: keyId(publicIdentityOf(keys).identity),
        direction: "payload",
      },
    });
    if (!opened.ok) {
      throw new Error(
        `refusing job ${job.id}: its payload did not verify as coming from ` +
          `the app this device paired with (${opened.reason})`,
      );
    }
    return JSON.parse(opened.plaintext) as JobPayload;
  }

  /**
   * The pinned key for the site a stub names — cloud_009 §5.
   *
   * One place, because both legs need it and they must agree: opening the
   * payload with site A's key while sealing the answer to site B is a job
   * that runs, produces something nobody can read, and reports success.
   *
   * A site the map does not hold is refused by name rather than falling back
   * to any key at hand. The fallback is the failure this exists to prevent —
   * the relay chooses `stub.site`, and a daemon that treats an unknown site
   * as "probably the one I know" has handed the choice of which key verifies
   * its work to the party the pinning is defending against.
   */
  /**
   * The sites this daemon is pinned to, as the upstream last described them.
   *
   * Seeded from the pairing and replaced by every heartbeat — cloud_009 §5.
   * Held here rather than read from options each time because it *changes*:
   * a set frozen at construction would serve a site whose consent ended
   * until the process restarted.
   */
  #sites: Map<string, PublicIdentity>;

  /** Every site ever approved here, with the key it was approved under. */
  readonly #known: Map<string, PublicIdentity>;

  /**
   * Ids whose key has been superseded, and until when this machine will still
   * serve them — byollm_009 Amendment C, `retiringUntil`.
   *
   * A rotation is not instant on the wire. Work enqueued a minute before it
   * was signed by the old key and names the old id, and a daemon that dropped
   * that pin the moment the projection moved would refuse jobs that are
   * perfectly good — a flag day, for everyone whose heartbeat happened to
   * arrive on the wrong side of the change.
   *
   * **This machine's clock decides**, not the projection's deadline alone.
   * The upstream proposes a moment; a value in the past is already over and a
   * value beyond the protocol's window is clamped to it. A projection that
   * could extend this at will would be a two-key site forever, decided by the
   * party the design does not trust.
   */
  readonly #retiring = new Map<string, number>();

  /** The last version offered, so the event fires on change rather than on every beat. */
  #updateOffered: string | undefined;

  /** Set while this machine is finishing its work and taking none. */
  #draining = false;

  /**
   * Sites this device has actually run work for, so the first one is loud.
   *
   * Amendment K moved site policy to the control plane: there is no longer a
   * ceremony on this machine where somebody says yes to a site, which is a
   * real reduction in what a device owner controls and is recorded as an
   * accepted trade. **This set is the mitigation.** The first job from a site
   * this machine has never served announces itself, so a change made in an
   * account is still loud at the hardware.
   *
   * Fired at admission, before the backend is touched. A notice that arrived
   * after the first job had run would be a receipt rather than a warning, and
   * the thing worth warning about is the first one.
   *
   * Distinct from {@link #known}, which is the *pinning* record and must be
   * written the moment a key is first seen. This is about work, and the two
   * answer different questions: "which key is this site's" and "has this
   * machine ever done anything for it".
   */
  readonly #served = new Set<string>();

  /**
   * Take a control-plane key that arrived after this loop started.
   *
   * `byollm connect` is a different process: it writes a new pairing and the
   * running daemon goes on holding the one it was constructed with. Without
   * this, a re-pair looks like it worked, the file gains the key, and the
   * loop keeps refusing every roster — while overwriting the file's good
   * state with its own stale refusal. Which is exactly what happened to
   * Todd's device the first time anybody re-paired for real.
   *
   * Approvals already reach this loop through the file for the same reason.
   * This is that mechanism, for the other thing pairing produces.
   *
   * **Adopted only when there is none.** A key that could be *replaced* from
   * disk would be a downgrade path: anything that could write the file could
   * swap the authority this device checks grants against. Rotation is
   * Amendment C's ceremony, not a file edit.
   */
  adoptControlPlaneKey(key: string): void {
    if (this.#controlPlanePublic !== undefined) return;
    this.#controlPlanePublic = key;
  }

  /**
   * Take the upstream's site set, refusing a key that moved under an id.
   *
   * Adds and removals are ordinary: consent is a thing users change, and a
   * site leaving the set is revoked for that site alone. A **changed key for
   * an id already pinned** is not ordinary — the map is keyed by identity key
   * id, so a new identity is a new entry, and this is the encryption key
   * moving under an identity whose fingerprint somebody already compared.
   * Pinning exists to refuse exactly that, so it is kept and reported rather
   * than replaced. Amendment A.3.1's rotation is an explicit path.
   */
  #applySites(
    sites: Record<string, PublicIdentity>,
    successions:
      | Record<
          string,
          { succeeds: Succession[]; retiringUntil?: number | undefined }
        >
      | undefined,
  ): void {
    for (const [id, site] of Object.entries(sites)) {
      // The upstream's account of a site, checked before anything is pinned.
      // A key that is not signed by the identity presenting it is what
      // `connect` refuses at pairing (`connect.ts`), and the heartbeat is the
      // same claim arriving later — an upstream that could add a site here
      // without this check would have a door around the ceremony.
      if (!verifyPublicIdentity(site)) {
        this.#refuseSite(
          id,
          "its encryption key is not signed by the identity presenting it",
        );
        continue;
      }
      // The map key is the site's identity key id (Amendment A §A.3) and
      // `stub.site` names the same id. If the key and the identity disagree,
      // a stub could name an id whose pin belongs to a different identity —
      // the pin lookup would succeed while pointing at the wrong site.
      if (keyId(site.identity) !== id) {
        this.#refuseSite(id, "the id it is filed under is not its key id");
        continue;
      }

      const approved = this.#known.get(id);
      if (approved === undefined && this.#rotateInto(id, site, successions)) {
        // A verified succession. Handled above rather than here because it is
        // not a stranger and not a substitution: it is a key this machine
        // already vouched for, signing for the one in front of it.
        continue;
      }
      if (approved === undefined) {
        /**
         * First sighting: pinned here, and served — Amendment K.
         *
         * There used to be a queue and a ceremony at this line. A site the
         * upstream offered sat unpinned and unserved until somebody ran
         * `byollm approve`, because "consent to serve a site lives on the
         * site's side of the relay, where the relay itself could write it;
         * the machine that will do the work says yes here."
         *
         * That fence moved rather than fell. Site policy is the control
         * plane's now, and what the device kept is the part a relay still
         * cannot forge: the **pairing** ceremony, where a human compared a
         * fingerprint, plus the pinning below. This machine still refuses a
         * key that moves under an id it has already pinned, and still runs
         * nothing without a grant signed by the key it pinned at pairing.
         *
         * What it no longer does is ask. The trade is recorded plainly: a
         * compromised control plane can point this device at a site its owner
         * never chose. Spend caps bound the damage; {@link
         * #served} makes it loud. It is the largest single reduction in
         * device-side control in this design, and it is deliberate.
         */
        this.#known.set(id, site);
        this.#sites.set(id, site);
        continue;
      }

      if (!sameKey(approved, site)) {
        // A key that moved under an id somebody already compared a
        // fingerprint of. Refused whether the id is currently served or was
        // dropped and re-offered: `#known` outlives consent precisely so
        // remove-then-re-add is not a way around this branch.
        this.#options.onEvent?.({ type: "site-key-changed", site: id });
        continue;
      }

      // Pinned from `#known` rather than from the heartbeat: the bytes this
      // machine seals to come off its own disk, having been approved once,
      // rather than off the wire every few seconds.
      this.#sites.set(id, approved);
    }

    for (const id of [...this.#sites.keys()]) {
      if (id in sites) continue;
      // Superseded rather than withdrawn: keep serving it until this machine's
      // own clock says the window is over. Checked here rather than at pin
      // time so that a site which withdraws consent *and* rotates still has
      // its work stopped — `sites` not containing the id is the only signal
      // for consent, and the window only holds the pin open, never the route.
      const until = this.#retiring.get(id);
      if (until !== undefined && this.#now() < until) continue;
      this.#retiring.delete(id);
      this.#sites.delete(id);
      // And stop the work already running for it — V1-7.
      //
      // Consent ending used to shrink the set and nothing else: a job
      // in flight ran to completion on somebody's machine, spending their
      // electricity or their API credit, and then failed at the seal because
      // the pin it needed had just been dropped. Full cost, no result, and
      // the one person who paid for it was the one who withdrew.
      for (const [leaseId, held] of this.#active) {
        if (held.site !== id) continue;
        this.#abandoned.add(leaseId);
        held.controller.abort();
        this.#options.onEvent?.({
          type: "refused",
          jobId: held.jobId,
          reason: `site ${id} withdrew consent while this job was running`,
        });
      }
    }
  }

  /**
   * Refuse an offer without touching what was approved.
   *
   * Deliberately *not* a removal. A site that is being served was approved
   * here, key and all; an upstream that starts sending a malformed record for
   * it has said nothing about consent, and treating garbage as revocation
   * would hand any upstream a way to unpin a site by sending nonsense. The
   * only thing that stops a site being served is its absence from the set,
   * which is the signal consent actually speaks through.
   */
  /**
   * Accept a site whose current key proves descent from one already approved.
   *
   * byollm_009 Amendment C, and the reason `SITES_LOCALLY_APPROVED` was
   * amended rather than exempted: **a verified succession is not a changed
   * key.** The refusal that rule exists for is a new key arriving with nothing
   * but the upstream's word for it. A key that arrives with a signature by the
   * key already pinned is the same site proving continuity, and accepting it
   * is the pin doing its job rather than being bypassed.
   *
   * Mechanically the two are far apart, which is what makes this safe to
   * write: a substitution presents different bytes *for the same key id* and
   * is refused a few lines below; a succession presents a *new key id* plus a
   * signature by the old one over a statement naming both.
   *
   * ## What the chain is walked against
   *
   * `#known`, which outlives consent — every site ever approved here,
   * including ids that were dropped. That is deliberate: a site that left the
   * allowlist and came back is still one this machine vouched for, and
   * rotation must not become a way to launder that distinction in either
   * direction.
   *
   * ## Where the succession is allowed to come from
   *
   * The projection, and nowhere else. Ruling 3 makes the control plane a
   * second authority precisely so that a stolen identity key is not by itself
   * enough to move a site: the proof must be one the control plane is also
   * publishing, which means somebody got at the dashboard as well. A
   * succession arriving on a stub, a request, or any other path a site
   * controls alone would give that second authority away, so there is exactly
   * one caller of this and it is the heartbeat.
   *
   * Returns whether the id was adopted. `false` means "not a succession" —
   * the caller carries on to the stranger path, which is the right answer for
   * a chain that verifies but reaches nobody this machine knows.
   */
  #rotateInto(
    id: string,
    site: PublicIdentity,
    successions:
      | Record<
          string,
          { succeeds: Succession[]; retiringUntil?: number | undefined }
        >
      | undefined,
  ): boolean {
    const offered = successions?.[id];
    if (!offered || offered.succeeds.length === 0) return false;

    const walk = walkSuccession({
      current: id,
      chain: offered.succeeds,
      approved: (candidate) => this.#known.has(candidate),
    });

    if (walk.failure === "broken-link" || walk.failure === "too-long") {
      // Either a broken site or the attack, and this daemon cannot tell which
      // — so it does what it does for every unverifiable claim: keeps the pin
      // it has and says so. Loudly, because a chain that fails to verify is
      // the one event here that nobody should have to go looking for.
      this.#refuseSite(
        id,
        walk.failure === "too-long"
          ? "its succession chain is longer than this daemon will walk"
          : "a link in its succession chain is not signed by the key before it",
      );
      return true;
    }

    if (walk.from === undefined) return false;

    const previous = this.#known.get(walk.from);
    /* c8 ignore next */
    if (!previous) return false;

    // The pin moves. Both ids stay in `#known`: the old one because
    // tombstones are how remove-then-re-add is refused, and the new one
    // because it is now a key this machine has pinned — by the only ceremony
    // available for it, which is the previous key's signature.
    this.#known.set(id, site);
    this.#sites.set(id, site);

    // The predecessor keeps its pin for the length of the window, so work
    // already signed under it still verifies. Clamped to the protocol's
    // constant: the upstream may retire a key sooner than the window, never
    // later — ruling 2 makes the overlap a protocol fact rather than the
    // site's to choose, and "forever" is the value a site would pick.
    const ceiling = this.#now() + RETIREMENT_WINDOW_MS;
    const proposed = offered.retiringUntil ?? ceiling;
    this.#retiring.set(walk.from, Math.min(proposed, ceiling));

    // Announced once per rotation rather than every heartbeat: the id is in
    // `#known` from here on, so this branch is not reached again for it.
    this.#options.onEvent?.({
      type: "site-rotated",
      site: id,
      from: walk.from,
      fromFingerprint: fingerprint(previous.identity),
      fingerprint: fingerprint(site.identity),
      path: walk.path,
    });
    return true;
  }

  #refuseSite(id: string, reason: string): void {
    this.#options.onEvent?.({ type: "site-refused", site: id, reason });
  }

  #pinFor(job: Pick<ClaimedStub, "id" | "site">): PublicIdentity {
    const identity = this.#options.identity;
    if (!identity) {
      throw new Error("this daemon has no keys, so it has no site to pin");
    }
    const fromMap = this.#sites.get(job.site);
    if (fromMap) return fromMap;
    // Names what this machine *is* paired with, not only what it refused.
    // An earlier draft dropped that half — "paired with X" stops being a
    // sentence when there are several — and `loop.test.ts` caught it: an
    // operator reading this is comparing two fingerprints, and one of them
    // was missing.
    const paired = [...this.#sites.keys()].sort();
    throw new Error(
      `refusing job ${job.id}: it names site ${job.site}, which this device ` +
        `is not paired with (paired with ${paired.join(", ")})`,
    );
  }

  /**
   * Report-and-forget.
   *
   * A failed *report* must not crash the loop or re-run the job: the lease
   * will lapse and the server will offer the work again, which is exactly the
   * recovery the protocol is built around.
   */
  async #safely(action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
    } catch (error) {
      this.#lastError =
        error instanceof Error ? error.message : "unknown error";
    }
  }

  /** Release everything on shutdown, so nothing waits for a lease to lapse. */
  /**
   * Stop claiming, and let what is running finish — B053.
   *
   * Deliberately not {@link shutdown}, which cancels the active jobs and
   * releases their leases. That is right for stopping and wrong for
   * updating: an update is elective and a job is not, so replacing the
   * binary under work somebody is waiting on trades their result for our
   * tidiness.
   *
   * Resolves when nothing is held, or when `waitMs` has passed — because a
   * job that outlives its own lease must not hold a machine out of service
   * indefinitely, and the lease is the thing that bounds it either way.
   *
   * Says how many it waited for and how many it gave up on, for the
   * update's line in the service log (#9594).
   */
  async drain(
    waitMs: number,
    sleep = pause,
  ): Promise<{ finished: number; stillRunning: number }> {
    this.#draining = true;
    const running = this.#active.size;
    const until = Date.now() + waitMs;
    while (this.#active.size > 0 && Date.now() < until) {
      await sleep(DRAIN_POLL_MS);
    }
    const stillRunning = this.#active.size;
    return { finished: Math.max(0, running - stillRunning), stillRunning };
  }

  /** Undo a drain — the machine claims again. */
  resumeClaiming(): void {
    this.#draining = false;
  }

  async shutdown(reason: "shutdown" | "pause"): Promise<void> {
    this.#stopped = true;
    const leases = [...this.#active.entries()].map(([leaseId, held]) => ({
      jobId: held.jobId,
      leaseId,
    }));
    this.cancelAll();
    if (leases.length === 0) return;
    await this.#safely(() =>
      this.#options.client.release({
        runnerId: this.#options.runnerId,
        leases,
        reason,
      }),
    );
  }
}

/** Case-insensitive model match that tolerates Ollama's `:latest` suffix. */
function modelPresent(models: readonly string[], wanted: string): boolean {
  const target = wanted.toLowerCase();
  return models.some((model) => {
    const id = model.toLowerCase();
    return (
      id === target || id === `${target}:latest` || `${id}:latest` === target
    );
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    /*
     * An abort that already happened fires no listener.
     *
     * Subscribing was the whole of the wiring, and the common case walks
     * straight past it: a stop lands while `tick()` is in flight, the tick
     * finishes, and the loop calls this with a signal that is already
     * aborted — so it waits out a full heartbeat before the `while` test
     * gets a chance to see it. Ten seconds to answer Ctrl-C, and long enough
     * under launchd for a polite stop to be escalated to a kill.
     *
     * **An AbortSignal is a latch, not an event.** It has to be read as well
     * as subscribed to.
     */
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
