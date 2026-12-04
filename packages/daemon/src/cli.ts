import { spawnLocalServer } from "./local-server.js";
import { gigabytes } from "./memory-gate.js";
import { access } from "node:fs/promises";
import { emphasise, terminalContext } from "./emphasis.js";
import { backendVerifier, setModel, showModel } from "./model.js";
import {
  addModels,
  readRefusals,
  whatCanBeAdded,
  type AddableModel,
} from "./add-models.js";
import { CODEX_FLOOR, machineCodex, type CodexSource } from "./codex-models.js";
import { preflight } from "./preflight.js";
import { HANDED_OFF_SAYS, offerInbox, update } from "./update.js";
import { realUpdateDeps, type Host } from "./update-deps.js";
import {
  announceArrival,
  rememberUpdate,
  updateJournal,
  type UpdateJournal,
} from "./update-journal.js";
import type { Provenance } from "./provenance.js";
import { runLogin, type LoginCommand } from "./login.js";
import { createBackend } from "./backends/index.js";
import { fileImageProbeStore } from "./images.js";
import type { Backend, BackendErrorCode } from "./backends/types.js";
import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { dirname } from "node:path";
import { Writable } from "node:stream";
import { createInterface } from "node:readline/promises";
import { FAILURES_BEFORE_ALARM, readHealth } from "./health.js";
import {
  beatWriterIsGone,
  readHeartbeat,
  type DaemonHeartbeat,
} from "./heartbeat.js";
import { InputEnded, runSetup, terminalIo, type TerminalIo } from "./setup.js";
import {
  jsonFace,
  NeedsFlag,
  NotAnAnswer,
  terminalFace,
  yesFace,
  type Face,
  type YesFlags,
} from "./questions.js";
import {
  manageServices,
  misTypedReport,
  misTypedServices,
  readExistingConfig,
  summarise,
  writeManaged,
  type ServiceBlock,
} from "./services-manage.js";
import type { BackendId } from "@byollm/protocol";
import { backendDescriptor, backendName, classifyCost } from "@byollm/protocol";
import { fingerprint } from "@byollm/protocol";
import { normalizeOrigin, UnusableOrigin } from "./origins.js";
import { Budgets, type BudgetRefusal } from "./budgets.js";
import { ClientError, ProtocolClient } from "./client.js";
import {
  REVOKED_SENTENCE,
  clearRevokedMark,
  revokedMark,
  revokedRemedy,
} from "./revoked.js";
import { TEST_YOUR_DEVICE } from "./test-your-device.js";
import { diagnoseRoute } from "./diagnose.js";
import {
  DaemonConfig,
  loadConfig,
  writeConfig,
  type CommunityBudget,
} from "./config.js";
import { connect } from "./connect.js";
import {
  IngressLog,
  parseIngressLine,
  stripControlChars,
  type IngressEntry,
} from "./ingress.js";
import { isOf, jobsMatching, LogRenderer, standing } from "./logs.js";
import { readHostMemory } from "./memory.js";
import { modelLoadQuestion } from "./model-memory.js";
import { probeLocalServers } from "./probe-local.js";
import { unusedModelsReport } from "./unused-models.js";
import { stopLine } from "./stop-remedy.js";
import type { MemoryPressure, MemoryReading } from "./memory.js";
import { DeviceIdentity } from "./identity.js";
import {
  consoleAgentUnavailable,
  runConsoleAgent,
  CONSOLE_BOX_ENDPOINT,
} from "./console-agent-main.js";
import { ConsoleAgentSpec } from "./console-agent-spec.js";
import { CONSOLE_DEVICE_ENDPOINT, consoleListener } from "./console-listen.js";
import { Pairings, recordSites } from "./pairings.js";
import { dollars, SpendLedger } from "./spend.js";
import { SpentGrants } from "./spent-grants.js";
import {
  daemonPaths,
  overriddenRootNotice,
  type DaemonPaths,
} from "./paths.js";
import {
  forgetKeptRunningByIfGone,
  howItRuns,
  keptRunningSentence,
  readKeptRunningBy,
  supervisorName,
  supervisorPid,
  tellSupervisor,
  writeKeptRunningBy,
} from "./supervised.js";
import { Runner, type RunnerEvent } from "./runner.js";
import {
  clearAppRemoved,
  readAppRemoved,
  watchForTheApp,
  writeAppRemoved,
  type After,
} from "./app-note.js";
import { oldAppNode, oldAppNodeLine } from "./app-node.js";
import {
  installedProgram,
  installService,
  processIsGone,
  removeLoginEntry,
  serviceState,
  spawnCommand,
  spawnDetached,
  uninstallService,
  type CommandRunner,
  type ServiceState,
} from "./install.js";
import {
  SERVICE_LABEL,
  serviceIsInstalled,
  servicePlan,
  servicePlatform,
  type ServicePlan,
  type ServicePlatform,
  type ServiceTarget,
} from "./service.js";
import { authNote, renderServices } from "./service-line.js";
import { readServiceStates, writeServiceStates } from "./service-states.js";
import { DAEMON_VERSION, formatVersion } from "./index.js";

const USAGE = `byollm — run an app's LLM jobs on your own models.

  byollm setup                answer three questions instead of editing JSON
  byollm setup --yes [--service <name>]... [--default <name>]
                              take every default, for a script or an agent
  byollm setup --json         the same questions as JSON lines, for a program
  byollm connect [<url>]      pair with an app and start running its jobs
  byollm forget <url>         drop a pairing
  byollm name [<name>]        what this device calls itself when it pairs
  byollm start                run in the background, across restarts
  byollm stop                 stop running in the background
  byollm run                  run here in the foreground, and watch the log
  byollm run --supervised <name>  run under <name>, which keeps it running;
                              status, start and stop then defer to <name>
  byollm status               what is connected, what is running, what it cost
  byollm status --json        the same device in one JSON object, for a program
  byollm log [--full] [-n N]  every prompt that has run on this device
  byollm logs [--tail N] [--follow]  what this device did, one line per event
  byollm logs --job <id>      one job's lines, and where it stands
  byollm services             each service: health, who it is offered to, model
  byollm services manage      turn services on and off, and share them
  byollm services add-models  add Claude's other models, and the OpenAI models
                              in Codex's list, as services, after asking
  byollm model <svc> <name>   check a model answers, then use it
  byollm offer <service> <scope>  who a service is offered to (private|team)
  byollm budget community     how many jobs other people may run here
  byollm sites                which sites this device serves

Config lives in ~/.byollm/config.json. Everything this daemon has ever run is
in ~/.byollm/ingress.log — it is yours to read and yours to delete.

minAvailableMemoryBytes in that config is the memory this device keeps free: a
job that would load a model is refused below it. It does not know how big your
models are, so set it to fit your largest one.
`;

/**
 * Commands that moved, and what they moved to — byollm_020.
 *
 * Kept working for a window rather than deleted, because Kevin, Casul and
 * Rob have these in their shells and their notes today. A rename that
 * answers "unknown command" is a rename that costs somebody their afternoon
 * for no reason: the old word still does the right thing, and says once what
 * to type next time.
 *
 * `pause`/`resume` are not in here, because they were not renamed. They were
 * removed — {@link REMOVED} — and the difference is the point of the map:
 * this one promises the old word still does the old thing.
 */
/**
 * How long a drain waits for running work before an update proceeds — B053.
 *
 * A job that outlives this holds a lease the hub will reclaim anyway, and a
 * machine cannot be held out of service indefinitely by one slow prompt.
 */
const UPDATE_DRAIN_MS = 120_000;

/** How often the update watcher looks for an offer. Nothing is waiting on a person. */
const UPDATE_POLL_MS = 1_000;

/**
 * Verbs that are gone, and say so — B043, ruled by Todd 2026-09-04.
 *
 * `pause` did not do what its own status screen claimed. It wrote a flag,
 * and the running daemon never read it: the flag reached exactly two places,
 * a probe heartbeat sent during `connect` and the `status` headline, which
 * printed `PAUSED` in the top line while the daemon underneath went on
 * claiming work and spending money. Somebody who paused a machine and
 * checked on it was told the thing they wanted to hear by a screen that had
 * not asked the daemon anything.
 *
 * So this is not a feature being retired for tidiness. Removing it is how
 * the lie stops, and it is why these do not become aliases for `stop`: an
 * alias must do the same thing under a new name, and `stop` unregisters
 * supervision — more destructive than what the person typed, arriving
 * through the fix for it.
 *
 * Idling without giving up startup is now `byollm stop` and `byollm start`,
 * which costs one command each since B036 made re-registration free.
 */
const REMOVED = {
  pause: "stop",
  resume: "start",
} as const;

/**
 * What a removed verb says. Deliberately not the shape of a rename notice:
 * that one ends "still works for now", and this one has to end the opposite
 * way or it reads as a nudge somebody can ignore.
 */
function removedNotice(was: keyof typeof REMOVED): string {
  return (
    `\`byollm ${was}\` has been removed — use \`byollm ${REMOVED[was]}\`.\n\n` +
    `  byollm stop    stops the daemon and unregisters it from startup\n` +
    `  byollm start   brings it back\n\n` +
    `It did not do what it said: the flag it wrote was never read by the ` +
    `running\ndaemon, so a machine you had "paused" went on claiming work.\n`
  );
}

/** "one app" / "3 apps", so the line reads as a sentence either way. */
function describeOrigins(origins: readonly string[]): string {
  return origins.length === 1
    ? `paired with ${origins[0] ?? "one app"}`
    : `paired with ${String(origins.length)} apps`;
}

/** Exit codes: 0 fine, 1 a real failure, 2 the user asked for something wrong. */
export type ExitCode = 0 | 1 | 2;

/**
 * Everything the CLI touches outside itself.
 *
 * byollm_002 calls the meter the product's soul, which means it has to be
 * testable rather than merely observable by a human at a terminal. Injecting
 * the streams, the state directory and the confirmation prompt lets the tests
 * drive the real commands against a temporary `BYOLLM_HOME`.
 */
export interface CliIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** Answers the scarier-confirmation prompt when widening access. */
  readonly confirm: (question: string) => Promise<boolean>;
}

const defaultIo: CliIo = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  confirm: confirmInteractively,
};

/** Run one command. Exported so the tests drive the same code a user does. */
/**
 * One service's backend, built the way the daemon builds it.
 *
 * `baseUrl` is not optional decoration for an HTTP-class transport — the
 * constructor throws without it. Building backends from the id alone crashed
 * `byollm run` for every Ollama user, and the test that caught it was one
 * about revocation, which is the kind of luck not to rely on twice.
 */
export function backendFor(config: {
  readonly type: BackendId;
  readonly baseUrl?: string | undefined;
}): Backend {
  return createBackend(
    config.type,
    config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl },
  );
}

/**
 * The preflight's dependencies, defaulted to the real ones — B047.
 *
 * Built here rather than inside each command so that `start` and `run` ask
 * the same question the same way. Two implementations of one rule is the
 * defect this whole audit keeps finding.
 */
async function preflightFor(
  paths: DaemonPaths,
  io: CliIo,
  interactive: boolean,
  options: {
    platform?: NodeJS.Platform;
    verify?: (config: {
      readonly type: BackendId;
      readonly model: string;
      readonly baseUrl?: string | undefined;
    }) => Promise<{
      readonly answers: boolean | undefined;
      readonly detail?: string | undefined;
      /** How the check failed, when it did — #12289. */
      readonly failure?: BackendErrorCode | undefined;
    }>;
    login?: (command: LoginCommand) => Promise<boolean>;
    ask?: (question: string) => Promise<string>;
  },
): Promise<void> {
  const loaded = await loadConfig(paths.config);
  await preflight({
    loaded,
    device: await labelFor(paths, undefined),
    io,
    interactive,
    ask:
      options.ask ??
      (async (question) => {
        const rl = createInterface({
          input: process.stdin,
          output: process.stderr,
        });
        try {
          return await rl.question(question);
        } finally {
          rl.close();
        }
      }),
    platform: options.platform ?? process.platform,
    verify:
      options.verify ??
      ((config) =>
        backendVerifier(() => backendFor(config))(config.type, config.model)),
    login:
      options.login ??
      ((command) =>
        runLogin(command, (text) => {
          io.err(text);
        })),
    signInFor: (config) => backendFor(config).signIn,
  });
}

export async function runCli(
  argv: readonly string[],
  options: {
    paths?: DaemonPaths;
    io?: Partial<CliIo>;
    /**
     * Stops the polling loop. The executable wires this to SIGINT/SIGTERM;
     * anything embedding the CLI (including its tests) can stop it the same
     * way rather than by killing the process.
     */
    signal?: AbortSignal;
    /**
     * The machine's service supervisor. Injected by the tests so that neither
     * `install` nor `status` ever spawns a real `launchctl` — a unit test that
     * shells out to the host's init system is a unit test that installs
     * something on whoever runs it.
     */
    service?: ServiceIo;
    /**
     * How long a parked daemon waits between asking whether it has been
     * re-paired. Injected by the tests for the same reason `service` is: the
     * real interval is tuned for a person watching a machine, and a test that
     * waited it out would spend that time doing nothing.
     */
    parkPollMs?: number;
    /**
     * Is something restarting us if we exit? Defaults to "no TTY, so yes".
     * Injected because the parked-daemon behaviour only exists under a
     * supervisor, and a test runner attached to a terminal looks like a
     * person at a prompt — which is the other branch entirely.
     */
    supervised?: boolean;
    /**
     * The environment to read the supervisor's pid from — B241.
     *
     * **Not the same seam as `supervised` above, and the difference is the
     * whole reason this exists.** `supervised` states the answer; this states
     * the INPUT the answer is derived from, so a test can exercise the
     * derivation itself — which is what `start-says-what-is-signed-out.test.ts`
     * is for, and why it could not use `supervised`.
     *
     * Before this, saying "there is a supervisor" meant setting
     * `process.env` on the whole process, and `process.env` is shared across
     * vitest's worker threads. Two files did it, and their paired runs failed
     * 8% of the time: each hung waiting on a supervisor the other had
     * announced. A global is not a fixture.
     */
    env?: NodeJS.ProcessEnv;
    /**
     * Which machine this is, and how a backend is checked and signed in —
     * B047's seams.
     *
     * The preflight spends a real canary and can hand the terminal to a
     * vendor CLI. Both are injected so a test can drive the whole shape
     * without spending money or opening a browser, and so the Windows branch
     * is reachable from the machines we own.
     */
    platform?: NodeJS.Platform;
    /**
     * Is a person here to answer? Defaults to "is stdout a terminal".
     *
     * Separate from `supervised`, which asks whether something restarts us.
     * They usually agree and they are not the same question, and the
     * preflight turns on this one: a canary costs money and a login prompt
     * needs somebody to type.
     */
    interactive?: boolean;
    /**
     * This machine's Codex: its version and its list of models — #12051.
     * Injected so no test runs the real `codex` or reads a real `~/.codex`.
     */
    codex?: CodexSource;
    verify?: (config: {
      readonly type: BackendId;
      readonly model: string;
      readonly baseUrl?: string | undefined;
    }) => Promise<{
      readonly answers: boolean | undefined;
      readonly detail?: string | undefined;
      readonly failure?: BackendErrorCode | undefined;
    }>;
    login?: (command: LoginCommand) => Promise<boolean>;
    /** How the preflight asks. Injected so tests are not a TTY. */
    ask?: (question: string) => Promise<string>;
    /**
     * The daemon's clock for the app check — #11051. Injected so a test can
     * fire the minute's second look and the daily one without waiting a day.
     */
    after?: After;
  } = {},
): Promise<ExitCode> {
  const [command, ...rest] = argv;
  const paths = options.paths ?? daemonPaths();
  const io: CliIo = { ...defaultIo, ...options.io };
  const signal = options.signal;
  // Resolved once: three call sites each falling back separately is three
  // chances to pass the wrong one, and the object is a description of this
  // process, not a connection to anything.
  const service = options.service ?? defaultServiceIo();

  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      io.out(USAGE);
      return 0;
    case "--version":
    case "version":
      // The full tuple, not a bare version. byollm_010 §5: an issue that
      // arrives without a platform costs a round trip to learn one.
      io.out(formatVersion());
      return 0;
    case "setup":
      return commandSetup(paths, rest, io, signal);
    case "connect":
      return commandConnect(paths, rest, io, signal);
    case "name":
      return commandName(paths, rest, io);
    case "console-agent":
      return commandConsoleAgent(paths, rest, io);
    case "run":
      return commandRun(
        paths,
        rest,
        io,
        signal,
        options.parkPollMs,
        options.supervised,
        options.interactive,
        {
          ...(options.platform === undefined
            ? {}
            : { platform: options.platform }),
          ...(options.verify === undefined ? {} : { verify: options.verify }),
          ...(options.login === undefined ? {} : { login: options.login }),
          ...(options.ask === undefined ? {} : { ask: options.ask }),
        },
        service,
        options.after,
      );
    case "status":
      /* `--json` is the only argument it reads. Anything else is ignored, as
         it always was, so plain `status` returns what it returned. */
      return rest.includes("--json")
        ? commandStatusJson(paths, io, service, options.codex ?? machineCodex())
        : commandStatus(paths, io, service, options.codex ?? machineCodex());
    case "log":
      return commandLog(paths, rest, io);
    case "logs":
      return commandLogs(paths, rest, io, signal);
    case "start":
      return commandInstall(paths, io, service, options.interactive, {
        ...(options.platform === undefined
          ? {}
          : { platform: options.platform }),
        ...(options.verify === undefined ? {} : { verify: options.verify }),
        ...(options.login === undefined ? {} : { login: options.login }),
        ...(options.ask === undefined ? {} : { ask: options.ask }),
      });
    case "stop":
      return commandUninstall(paths, io, service);
    case "allow":
      return commandRetiredAdmission("allow", io);
    case "disallow":
      return commandRetiredAdmission("disallow", io);
    case "offer":
      return commandOffer(paths, rest, io, service, options.env);
    case "budget":
      return commandBudget(paths, rest, io, service, options.env);
    case "sites":
      return commandSites(paths, io);
    case "approve":
      return commandRetiredApprove(io);
    case "forget":
      return commandForget(paths, rest, io);
    case "services":
      /**
       * One sub-verb, and everything else is refused rather than ignored.
       *
       * `byollm models claude fake` once listed every service and exited zero,
       * because the arguments were dropped on the floor — a command asked to
       * SET something answered by LISTING, and reported success for work it
       * never did. The same trap is one typo away here (`byollm services
       * mange`), and the same rule closes it: a verb handed arguments it has
       * no use for says so and names the one it has.
       */
      if (rest[0] === "add-models") {
        return commandServicesAddModels(
          paths,
          io,
          rest.slice(1),
          options.codex ?? machineCodex(),
        );
      }
      if (rest[0] === "manage") {
        return commandServicesManage(
          paths,
          io,
          rest.slice(1),
          signal,
          options.env,
        );
      }
      /* byollm_021 §5's `--probe-images`: the image probes are paid calls on
         a metered backend, so they run when a kind is added and when asked,
         and this is the asking. */
      if (
        rest.length > 0 &&
        !(rest.length === 1 && rest[0] === "--probe-images")
      ) {
        io.err(
          `byollm services takes no arguments, and got ` +
            `${rest.map((arg) => JSON.stringify(arg)).join(" ")}.\n\n` +
            `  byollm services                 every service, and the model it runs\n` +
            `  byollm services --probe-images  ask the image services again\n` +
            `  byollm services manage          turn services on and off\n` +
            `  byollm services add-models      add Claude's and OpenAI's other models\n`,
        );
        return 2;
      }
      return commandServices(paths, io, service, rest[0] === "--probe-images");
    case "model":
      return commandModel(paths, rest, io);
    /* Gone, and saying so rather than doing something adjacent — see
       {@link REMOVED} for why these are not aliases. */
    case "pause":
    case "resume":
      io.err(removedNotice(command));
      return 2;
    default:
      io.err(`unknown command: ${command}\n\n${USAGE}`);
      return 2;
  }
}

// -- install ------------------------------------------------------------------

/**
 * Everything the install commands touch outside themselves.
 *
 * Injected so the tests drive the real code with a fake `launchctl`: the
 * alternative is a command nobody can test on the machine they are writing it
 * on, which for three operating systems means two of them are checked by
 * hoping.
 */
export interface ServiceIo {
  readonly platform: ServicePlatform;
  readonly execPath: string;
  readonly scriptPath: string;
  readonly run: CommandRunner;
  readonly home?: string;
  readonly uid?: number;
  /** Windows only: who the scheduled task belongs to, so it needs no admin. */
  readonly user?: string;
  /**
   * Windows only: where the Startup fallback is written.
   *
   * Here so a test can point it somewhere disposable. See
   * {@link ServiceTarget.appData} — the suite was writing into the real one.
   */
  readonly appData?: string;
  /**
   * How install waits between probes while confirming the daemon came up.
   *
   * Injected for the same reason `run` is: the confirmation is a real poll
   * with real delays, and a suite that spends six seconds proving it is a
   * suite somebody starts skipping.
   */
  readonly wait?: (ms: number) => Promise<void>;
  /**
   * The three facts `start` needs to tell "a person ran me" from "the daemon
   * I am about to boot out ran me" — #9572. All absent in a test that does
   * not set them, which is the person case: nothing here reads the real
   * environment or the real parent unless {@link defaultServiceIo} put it in.
   */
  readonly env?: NodeJS.ProcessEnv;
  readonly parentPid?: number;
  /** Run a command in its own session, output to a file. See `spawnDetached`. */
  readonly detach?: (
    command: readonly string[],
    env: NodeJS.ProcessEnv,
    logPath: string,
  ) => Promise<boolean>;
  /** Has `pid` certainly exited? See `processIsGone`. */
  readonly isGone?: (pid: number) => boolean;
}

/**
 * How this process was started, as something a service file can point at.
 *
 * `process.argv[1]` is the CLI's own entry script. It is the right answer for
 * a global install and the wrong one for `npx`, which is why the plan refuses
 * the second — see `refuseToSupervise`.
 */
export function defaultServiceIo(): ServiceIo {
  return {
    /* `servicePlatform`, not a ternary — B103. The same three-way
       classification was written out here while the function holding its
       reasoning had no callers at all: *"everything that is not macOS or
       Windows is treated as systemd… guessing wrong loudly beats refusing to
       run on a platform somebody actually has."* That paragraph is the
       decision, and a copy of the branches carries none of it. */
    platform: servicePlatform(process.platform),
    execPath: process.execPath,
    scriptPath: process.argv[1] ?? "",
    run: spawnCommand,
    env: process.env,
    parentPid: process.ppid,
    detach: spawnDetached,
    isGone: processIsGone,
    // `getuid` is absent on Windows, where nothing reads it.
    uid: process.getuid?.() ?? 0,
    /* Who the Windows task belongs to — B036. `USERDOMAIN` is absent on a
       machine that is not domain-joined, where the bare name is what
       `schtasks` wants anyway. Only Windows reads this. */
    ...(process.env["USERNAME"] === undefined
      ? {}
      : {
          user: process.env["USERDOMAIN"]
            ? `${process.env["USERDOMAIN"]}\\${process.env["USERNAME"]}`
            : process.env["USERNAME"],
        }),
  };
}

function serviceTarget(paths: DaemonPaths, service: ServiceIo): ServiceTarget {
  return {
    platform: service.platform,
    execPath: service.execPath,
    scriptPath: service.scriptPath,
    ...(service.home === undefined ? {} : { home: service.home }),
    ...(service.uid === undefined ? {} : { uid: service.uid }),
    ...(service.user === undefined ? {} : { user: service.user }),
    ...(service.appData === undefined ? {} : { appData: service.appData }),
    root: paths.root,
  };
}

/**
 * Run in the background from now on — cloud_002.
 *
 * The command that makes a machine keep its promise. Everything a roster
 * assumes — that this machine is there, that work sent to it runs — depends on
 * a process that outlives the window somebody typed in.
 */
async function commandInstall(
  paths: DaemonPaths,
  io: CliIo,
  service: ServiceIo,
  interactive = process.stdout.isTTY,
  preflightOptions: {
    platform?: NodeJS.Platform;
    verify?: (config: {
      readonly type: BackendId;
      readonly model: string;
      readonly baseUrl?: string | undefined;
    }) => Promise<{
      readonly answers: boolean | undefined;
      readonly detail?: string | undefined;
      readonly failure?: BackendErrorCode | undefined;
    }>;
    login?: (command: LoginCommand) => Promise<boolean>;
    ask?: (question: string) => Promise<string>;
  } = {},
): Promise<ExitCode> {
  const keeper = await readKeptRunningBy(paths.supervisor);
  if (keeper !== undefined) {
    io.out(`${keptRunningSentence(keeper.by)}\n`);
    return 0;
  }
  const notYet = await nothingToSupervise(paths, io);
  if (notYet !== undefined) return notYet;
  const handed = await handOffFromTheDaemon(paths, io, service);
  if (handed !== undefined) return handed;
  await waitForTheDaemonWeReplace(io, service);
  const result = await installService(
    serviceTarget(paths, service),
    service.run,
    service.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    (await revokedMark(paths.health)) !== undefined,
  );
  for (const line of result.lines) (result.ok ? io.out : io.err)(`${line}\n`);
  /**
   * The same moment, reached the other way.
   *
   * `byollm setup` ends here for most people, but somebody who paired earlier
   * and ran `byollm start` on its own has arrived at exactly the point where
   * the device is running and the promise becomes true — and had nothing
   * telling them so. One sentence, one definition, both callers.
   */
  if (result.ok) {
    /**
     * A service that cannot sign in is named here, where somebody is looking
     * — B036.
     *
     * Kevin's daemon started cleanly and served nothing, because `claude` was
     * signed out. Everything was working: the task registered, the process
     * ran, `status` was honest, and the one screen he was actually watching
     * said the install had succeeded. He found out by noticing that no work
     * arrived.
     *
     * That line read services.json — what the daemon's last probe recorded —
     * and Kevin then signed out and ran `start` and got nothing. B047: the
     * install waits for the daemon to be ALIVE, not for its first probe to
     * have landed, so the file is from before the sign-out on a used machine
     * and absent on a new one, and "absent is not signed-out" correctly says
     * nothing about either.
     *
     * So it asks now, and REPLACES the read-back rather than joining it. Two
     * answers to one question on one screen is how they come to disagree.
     */
    await preflightFor(paths, io, interactive, preflightOptions);
    io.out(`\n${TEST_YOUR_DEVICE}\n`);
  }
  return result.ok ? 0 : 1;
}

/**
 * `start` on a machine with nothing to serve installs nothing — #9703.
 *
 * **What happened.** 11-18, Kevin on klab (systemd, user session): `byollm
 * start` on a machine where byollm was never set up wrote a unit whose output
 * went to `~/.byollm/service.log`, in a directory that did not exist, and
 * systemd failed it with 209/STDOUT every ten seconds. Set up but unpaired, the
 * unit got further and fared no better: `run` with no pairing exits 2 (see
 * {@link nothingToServe}), and `Restart=always` started it again ten seconds
 * later, forever.
 *
 * **The other two were no better.** launchd's `KeepAlive` with a ten-second
 * `ThrottleInterval` is the same loop. Task Scheduler does not loop — its
 * `RestartOnFailure` answers a task that failed to launch, not one that exited
 * 2 — so Windows got a registered task whose daemon exits at once and stays
 * down until the next logon, with `start` having reported an install. None of
 * them can make an unpaired daemon useful, so the only right number of times
 * to start it is zero.
 *
 * **What it checks.** A pairing this version can read — that is what `run`
 * serves, so it is the one fact that decides whether the service can do
 * anything. A config file only chooses which first step to name: nothing
 * written means setup never ran, and `byollm setup` pairs as well; a config
 * with no pairing means `byollm connect` is the one step left.
 *
 * A revoked pairing is still a pairing here. The daemon parks over it rather
 * than exiting, so it is not a restart loop, and `installService` already
 * names that remedy.
 *
 * **What it does not touch.** The supervisor. A service installed earlier is
 * left exactly as it was: refusing to add a broken one is not a licence to
 * remove a working one, and `byollm stop` is the command for that.
 */
async function nothingToSupervise(
  paths: DaemonPaths,
  io: CliIo,
): Promise<ExitCode | undefined> {
  const pairings = new Pairings(paths.pairings);
  await pairings.load();
  if (pairings.list().length > 0) return undefined;
  reportSkipped(pairings, io);
  const configured = await access(paths.config).then(
    () => true,
    () => false,
  );
  io.err(
    configured
      ? "byollm start: this device is not paired with any app, so a " +
          "background service would have nothing to run and would only be " +
          "restarted, over and over.\n" +
          "Pair it first, then start it:\n" +
          "  byollm connect   pair this device\n" +
          "  byollm start     then keep it running\n" +
          "Nothing was installed.\n"
      : "byollm start: byollm has not been set up on this machine, so a " +
          "background service would have nothing to run and would only be " +
          "restarted, over and over.\n" +
          "Set it up first — this pairs the device and starts it for you:\n" +
          "  byollm setup\n" +
          "Nothing was installed.\n",
  );
  return 1;
}

/**
 * The variable a handed-off `start` carries: the pid it must outlive.
 *
 * Set only by {@link handOffFromTheDaemon}, on the one copy it starts, and
 * its presence is also what stops that copy handing off again.
 */
const START_AFTER_ENV = "BYOLLM_START_AFTER";

/**
 * How long a handed-off `start` waits for the daemon to exit before it
 * registers anyway. The daemon exits within seconds of a kept update; this
 * bound is for one that does not, and registering then (which restarts it)
 * is still the right end state: a supervised daemon on the installed code.
 */
const HAND_OFF_WAIT_MS = 120_000;

/**
 * `start`, run by the daemon it is about to re-register — #9572.
 *
 * **What happened.** 11-18, Todd's Mac Studio, the first device to take an
 * update offer: 0.1.4's updater installed 0.1.5 and ran `byollm start` as a
 * child to re-register. On launchd `start` begins with `launchctl bootout`
 * of the job — and the job is the daemon running it. launchd's own log:
 *
 *     booting out service: caller = launchctl[33584]<-node[33561]<-node[32458]
 *     service inactive: cloud.byollm.daemon
 *     removing service: cloud.byollm.daemon
 *
 * and no `bootstrap` after it, ever: removing the job killed its process
 * group, which held the `start` that was going to add it back. The update
 * worked and the machine was left with no service and no daemon.
 *
 * **Why the fix is here and not only in the updater.** A device runs the
 * updater of the version it is ON, so a fix in the updater reaches nobody
 * until they have already updated past it. But the `start` that updater runs
 * is the one it just INSTALLED. Putting the hand-off in `start` is what lets
 * a 0.1.4 or 0.1.5 device take the next release and come back up.
 *
 * **How it knows.** Either signal is enough:
 * - on macOS, `XPC_SERVICE_NAME` is our job label — launchd sets it in the
 *   job's environment and every child inherits it, and nothing a person
 *   types in a terminal carries it;
 * - anywhere, this process's parent is the pid the running daemon wrote in
 *   its heartbeat. (A beat is fire-and-forget, so this one alone could miss
 *   an update taken in the first seconds after start — as Todd's was, four
 *   seconds in — which is why launchd does not rely on it.)
 *
 * **What it does.** Starts a detached copy of itself carrying
 * {@link START_AFTER_ENV}, writing to the service log, and returns at once.
 * That copy waits for the daemon to exit and then does the ordinary install,
 * from outside the job it replaces. On Windows this is also what makes the
 * new daemon start at all: `schtasks /run` against a running task is ignored
 * (`IgnoreNew`), and the daemon's clean exit after an update is not a failure
 * Task Scheduler restarts.
 */
async function handOffFromTheDaemon(
  paths: DaemonPaths,
  io: CliIo,
  service: ServiceIo,
): Promise<ExitCode | undefined> {
  const env = service.env ?? {};
  if (env[START_AFTER_ENV] !== undefined) return undefined;
  const parent = service.parentPid;
  if (parent === undefined) return undefined;
  const inOurJob =
    service.platform === "darwin" && env["XPC_SERVICE_NAME"] === SERVICE_LABEL;
  const beat = await readHeartbeat(paths.heartbeat);
  if (!inOurJob && beat?.pid !== parent) return undefined;

  const logPath = servicePlan(serviceTarget(paths, service)).logPath;
  const started = await (service.detach ?? spawnDetached)(
    [service.execPath, service.scriptPath, "start"],
    { ...env, [START_AFTER_ENV]: String(parent) },
    logPath,
  );
  if (!started) {
    io.err(
      `byollm start was run by the daemon it re-registers (pid ${String(parent)}), ` +
        `and could not start a copy of itself to finish after that daemon exits.\n` +
        `Run \`byollm start\` from a terminal.\n`,
    );
    return 1;
  }
  io.out(
    `byollm start was run by the daemon it re-registers (pid ${String(parent)}); ` +
      `${HANDED_OFF_SAYS}. See ${logPath}\n`,
  );
  return 0;
}

/** The handed-off copy's half: let the old daemon go first, within a bound. */
async function waitForTheDaemonWeReplace(
  io: CliIo,
  service: ServiceIo,
): Promise<void> {
  const raw = service.env?.[START_AFTER_ENV];
  if (raw === undefined) return;
  const pid = Number(raw);
  if (!Number.isInteger(pid) || pid <= 0) return;
  const isGone = service.isGone ?? processIsGone;
  const wait = service.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const STEP_MS = 500;
  for (let waited = 0; waited < HAND_OFF_WAIT_MS; waited += STEP_MS) {
    if (isGone(pid)) {
      io.out(
        `re-registering: the daemon that ran this (pid ${raw}) has exited.\n`,
      );
      return;
    }
    await wait(STEP_MS);
  }
  io.out(
    `re-registering: the daemon that ran this (pid ${raw}) is still running ` +
      `after ${String(HAND_OFF_WAIT_MS / 1000)}s — re-registering anyway, which restarts it.\n`,
  );
}

async function commandUninstall(
  paths: DaemonPaths,
  io: CliIo,
  service: ServiceIo,
): Promise<ExitCode> {
  /* The other half of box-1 on 11-12: `stop` removed a unit that did nothing,
     and the `start` after it failed on a systemd that is not there. Under a
     supervisor neither has anything to act on, and saying so is the answer. */
  const keeper = await readKeptRunningBy(paths.supervisor);
  if (keeper !== undefined) {
    io.out(`${keptRunningSentence(keeper.by)}\n`);
    return 0;
  }
  /* The daemon the supervisor is running, so `stop` can see it exit before it
     says "Removed" — #9692. */
  const beat = await readHeartbeat(paths.heartbeat);
  const result = await uninstallService(
    serviceTarget(paths, service),
    service.run,
    {
      ...(beat === undefined
        ? {}
        : {
            pid: beat.pid,
            fresh: Date.now() - beat.at <= HEARTBEAT_STALE_AFTER_MS,
          }),
      ...(service.isGone === undefined ? {} : { isGone: service.isGone }),
      ...(service.wait === undefined ? {} : { wait: service.wait }),
    },
  );
  for (const line of result.lines) (result.ok ? io.out : io.err)(`${line}\n`);
  return result.ok ? 0 : 1;
}

/**
 * One line about supervision, for `status`.
 *
 * "It says it is paired" and "it is actually running" are different facts, and
 * the second is the one that matters at 2 a.m. The line is deliberately
 * blunt about the third state — installed but stopped — because that is the
 * one that looks fine from the dashboard and serves nothing.
 */
async function supervisionLine(
  plan: ServicePlan,
  state: ServiceState,
  revoked: boolean,
): Promise<string> {
  switch (state.state) {
    case "running":
      return `service: running under ${plan.supervisor}\n`;
    case "installed": {
      /**
       * And say *why*, when the file on disk can say it.
       *
       * "(last exit 2)" is a number somebody has to interpret, and the walk
       * showed what that costs: a device on rosters, serving nothing, and a
       * log full of routine lines because the failure was never in the log —
       * launchd could not start the program at all.
       *
       * The unit records absolute paths to the node that installed it. Under
       * a version manager those belong to one node version, so an ordinary
       * node upgrade leaves a service pointing at a binary that is gone. That
       * is invisible from every surface here, and it is one `stat` away from
       * being the first thing this line says.
       */
      /**
       * A revoked device is not a broken install — ruled 2026-09-03.
       *
       * "on rosters and serving nothing. See <log>" is the right sentence for
       * a daemon that will not start, and the wrong one for a daemon that has
       * been told to stop: it sends somebody to read a log that says exactly
       * what the line above already said, and it implies something on this
       * machine needs fixing. Nothing here does. The headline has named the
       * cause and the remedy, so this line stops competing with it.
       */
      if (revoked) {
        return `service: installed, not serving — ${REVOKED_SENTENCE}.\n`;
      }
      const program = await installedProgram(plan);
      const gone =
        program === null || program.exists
          ? ""
          : `\n  the program it runs is missing: ${program.path}\n` +
            `  (the node it was installed with was removed or upgraded — ` +
            `\`byollm start\` records the current one)\n`;
      return (
        `service: installed but NOT running (${state.detail}) — ` +
        `this device is on rosters and serving nothing. See ${plan.logPath}\n` +
        gone
      );
    }
    case "absent": {
      /**
       * "Not installed" is wrong on a machine that autostarts — 2026-09-02.
       *
       * `serviceState` asks the supervisor. On Windows the supervisor is
       * Task Scheduler, and every install had fallen to the Startup folder
       * instead — so `schtasks` truthfully reported nothing, and this line
       * told somebody whose daemon starts at every logon that jobs only run
       * while a terminal is open.
       *
       * The file is the evidence the supervisor cannot give. It says less
       * than a running check — a Startup entry means it will start, not that
       * it is up — and saying less accurately beats saying more wrongly.
       */
      const fallback = plan.fallback;
      if (fallback !== undefined && (await exists(fallback.unitPath))) {
        return (
          `service: starting from ${fallback.supervisor} at logon, not ` +
          `under ${plan.supervisor}\n` +
          `  ${fallback.caveat}\n` +
          `  startup: ${fallback.unitPath}\n`
        );
      }
      return `service: not installed — jobs only run while \`byollm run\` is open (\`byollm start\` fixes that)\n`;
    }
  }
}

// -- name ---------------------------------------------------------------------

/**
 * Read or set what this machine calls itself.
 *
 * The name is shown on the approval screen — the one moment somebody is
 * deciding whether to trust this machine, and the one moment "which of my
 * three laptops is this" is a question with consequences. A hostname answers
 * it badly and a person answers it well.
 *
 * It changes nothing already paired. A name is what a machine *offered* when
 * it asked, and rewriting an app's record of that afterwards would be this
 * daemon editing somebody else's memory of a decision they made.
 */
async function commandName(
  paths: DaemonPaths,
  args: readonly string[],
  io: CliIo,
): Promise<ExitCode> {
  const next = args[0];
  if (next === undefined) {
    io.out(`${await labelFor(paths, undefined)}\n`);
    return 0;
  }

  await mkdir(dirname(paths.label), { recursive: true });
  await writeFile(paths.label, `${next.slice(0, 120)}\n`, { mode: 0o600 });
  io.out(
    `This device will pair as ${next.slice(0, 120)}.\n` +
      "Anything already paired keeps the name it introduced itself with.\n",
  );
  return 0;
}

// -- console-agent -----------------------------------------------------------

/**
 * `byollm console-agent` — the box side of a browser console.
 *
 * **Not reachable from `byollm run`, and that is the design.** A capability
 * that lets a remote broker drive a pty should be absent from a laptop
 * daemon's behaviour rather than disabled in it, so it is started explicitly,
 * by the box's supervisor, and by nothing else. The pty it needs is not
 * installed outside the box image at all (Todd's ruling, 2026-09-16: node-pty
 * goes in the container build, with no dependency entry anywhere), so on an
 * ordinary machine this command has nothing to run and says so in one line.
 *
 * The session's arguments come from the hub, which is the party that decided
 * an owner may open this console. This command does not second-guess that —
 * it verifies what it can (every frame signed by the announced browser key,
 * and the sealed `hello` naming the same one) and writes every session to the
 * owner's feed, which is where the ruling puts the accountability.
 */
/**
 * Which shell a console lands in — the one thing this command will not guess.
 *
 * It used to read `BYOLLM_CONSOLE_SHELL` and fall back to `/bin/sh`. That
 * variable was set NOWHERE: not in the box's Dockerfile, not in its first
 * boot, not by the supervisor that starts this command. So every hosted
 * console since the feature shipped landed in a bare `/bin/sh`, while the
 * page's greeting told the operator it ran "a fixed list of commands" and
 * `box/test/restricted-shell.test.ts` went green about a fence that nothing
 * ever spawned. `ls` answered with the filesystem. B237.
 *
 * **A default reached by forgetting is not a default, it is the behaviour.**
 * So there is no default. The shell is named, or no console opens. The
 * unrestricted one is still reachable for local work, by asking for it in
 * words that cannot be typed by accident — which is the whole difference
 * between an escape hatch and a hole.
 */
/**
 * The session description, if one was given — the first argument that is
 * neither a flag nor a flag's value.
 *
 * `--shell` takes a path, and a naive `args[0]` would read that path as a
 * session spec and try to join a console with it. Exported so it can be
 * asserted directly: the listening form never returns, so a test that drove
 * the command to find out would hang instead of failing.
 */
export function consoleSpecArg(args: readonly string[]): string | undefined {
  const shellAt = args.indexOf("--shell");
  return args.find(
    (arg, at) =>
      !arg.startsWith("--") && !(shellAt !== -1 && at === shellAt + 1),
  );
}

type ConsoleShellChoice =
  | { readonly ok: true; readonly command: string; readonly fenced: boolean }
  | { readonly ok: false; readonly why: string };

const UNRESTRICTED = "--unrestricted-shell";

export function consoleShellChoice(
  args: readonly string[],
): ConsoleShellChoice {
  const at = args.indexOf("--shell");
  const named = at === -1 ? undefined : args[at + 1];
  const escaped = args.includes(UNRESTRICTED);

  if (at !== -1 && (named === undefined || named.startsWith("--"))) {
    return { ok: false, why: "`--shell` needs a path to the shell to run." };
  }
  if (named !== undefined && escaped) {
    return {
      ok: false,
      why: `\`--shell\` and \`${UNRESTRICTED}\` disagree about what to run.`,
    };
  }
  if (named !== undefined) return { ok: true, command: named, fenced: true };
  if (escaped) return { ok: true, command: "/bin/sh", fenced: false };
  return {
    ok: false,
    /* Names the wiring that is missing, because the box is where this goes
       wrong and a person reading this line is standing in front of one. */
    why:
      "no console shell configured.\n" +
      "Pass `--shell <path>` — on a hosted box that is `/opt/byollm-box/shell`,\n" +
      "the console fence. For an unfenced shell on your own machine, ask for\n" +
      `it: \`byollm console-agent ${UNRESTRICTED}\`.`,
  };
}

async function commandConsoleAgent(
  paths: DaemonPaths,
  args: readonly string[],
  io: CliIo,
): Promise<ExitCode> {
  const keys = await new DeviceIdentity(paths.keys).load(Date.now());

  const spec = consoleSpecArg(args);
  if (spec === undefined) {
    /**
     * No argument means LISTEN — B018c hole 2.
     *
     * The box holds a control socket and waits to be told a console is
     * wanted. Before this the command took a session description and nothing
     * ever gave it one: a console could be opened by a browser and never
     * joined, because the box did not know.
     *
     * The one-argument form stays, and is what this mode invokes per
     * announcement — so the path a real console takes is the same one a
     * person can drive by hand when something has gone wrong.
     */
    const pairings = new Pairings(paths.pairings);
    await pairings.load();
    const paired = pairings.list()[0];
    if (paired === undefined) {
      io.err(
        "byollm console-agent has nothing to listen to: this device is not paired.\n" +
          "Pair it first with `byollm connect`.\n",
      );
      return 1;
    }

    const shell = consoleShellChoice(args);
    if (!shell.ok) {
      io.err(`byollm console-agent will not open a console: ${shell.why}\n`);
      return 1;
    }

    const url = `${paired.origin.replace(/^http/, "ws")}${CONSOLE_DEVICE_ENDPOINT}`;
    io.out(`listening for consoles on ${paired.origin}\n`);
    /* Said at startup, every time, because the failure this replaces was a
       silent one: nothing anywhere named the shell a console would land in,
       so nothing could disagree with it out loud. */
    io.out(
      shell.fenced
        ? `console shell: ${shell.command}\n`
        : `console shell: ${shell.command} — UNRESTRICTED, the console fence is off\n`,
    );

    /* One writer for both halves — the listener's and the agent's. It was
       two identical lambdas, which is how the two ends of a console came to
       disagree about an alphabet in the first place. `fields` needs no
       default: spreading `undefined` spreads nothing. */
    const consoleLog = (
      message: string,
      fields?: Record<string, unknown>,
    ): void => {
      io.out(`${JSON.stringify({ console: message, ...fields })}\n`);
    };

    consoleListener({
      url,
      runnerId: paired.runnerId,
      keys,
      run: (announcement) =>
        runConsoleAgent({
          /* The endpoint from one definition, shared with the signer that
             has to name it identically — a URL built here and a signature
             built there, disagreeing by a character, is a 401 nobody can
             read. */
          url: `${paired.origin.replace(/^http/, "ws")}${CONSOLE_BOX_ENDPOINT}?session=${announcement.sessionId}`,
          sessionId: announcement.sessionId,
          deadlineAt: announcement.deadlineAt,
          keys,
          /* The data door is authenticated too, and signs over the SESSION —
             a signature captured from one cannot be replayed to join
             another. Without this the dial is refused 401 before the
             handshake, which is what attempt six hit. */
          runnerId: paired.runnerId,
          browser: announcement.browser,
          command: shell.command,
          args: [],
          cwd: process.env["HOME"] ?? "/",
          env: { ...process.env } as Record<string, string>,
          record: (entry) => {
            io.out(`${JSON.stringify({ consoleSession: entry })}\n`);
            return Promise.resolve();
          },
          /* The agent's own half of the picture, on the same stream as the
             listener's — one place to read when a console goes quiet. */
          log: consoleLog,
        }).then(() => undefined),
      log: consoleLog,
    });

    /* Returns only when the supervisor stops it: a listener that exited
       immediately would be a box that is never reachable, which is the state
       this command exists to end. */
    await new Promise<void>(() => undefined);
    return 0;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(spec);
  } catch {
    io.err("That session description is not JSON.\n");
    return 2;
  }

  const session = ConsoleAgentSpec.safeParse(parsed);
  if (!session.success) {
    io.err("That session description is not one this agent understands.\n");
    return 2;
  }

  /**
   * The by-hand form needs the pairing too, for the same reason listen mode
   * does: the data door wants a signature, and a signature needs the runner
   * this box is known by.
   *
   * This path exists so "the path a real console takes is the same one a
   * person can drive by hand when something has gone wrong" — which is only
   * true if it authenticates the same way. A version that dialled unsigned
   * would fail differently from production and be worse than useless for
   * debugging it.
   */
  const agentPairings = new Pairings(paths.pairings);
  await agentPairings.load();
  const agentPaired = agentPairings.list()[0];
  if (agentPaired === undefined) {
    io.err(
      "byollm console-agent cannot join a console: this device is not paired.\n" +
        "The hub will not accept an unsigned connection. Pair it first with `byollm connect`.\n",
    );
    return 1;
  }

  try {
    const why = await runConsoleAgent({
      url: session.data.url,
      sessionId: session.data.sessionId,
      deadlineAt: session.data.deadlineAt,
      keys,
      runnerId: agentPaired.runnerId,
      browser: session.data.browser,
      command: session.data.shell.command,
      args: session.data.shell.args,
      cwd: session.data.shell.cwd,
      env: session.data.shell.env,
      record: (entry) => {
        // The feed is the ruling's item 4, and it is deliberately the plainest
        // thing that cannot fail: a line on stdout, which the box's supervisor
        // already collects. A session that could not be recorded because a
        // writer was unavailable is exactly the session somebody would want.
        io.out(`${JSON.stringify({ consoleSession: entry })}\n`);
        return Promise.resolve();
      },
    });
    io.out(`${why}\n`);
    return 0;
  } catch (error) {
    const unavailable = consoleAgentUnavailable(error);
    if (unavailable !== undefined) {
      io.err(`${unavailable}\n`);
      return 1;
    }
    throw error;
  }
}

// -- connect -----------------------------------------------------------------

/**
 * Where `byollm connect` goes when nobody says — cloud_010's overnight brief.
 *
 * The reference hub, named once. A daemon that made somebody paste a URL
 * before it would do anything is a daemon whose first minute is a
 * copy-and-paste from a page they have not opened yet — and every one of them
 * would paste the same string.
 *
 * It is a default and not a lock: `byollm connect <url>` still goes wherever
 * it is pointed, which is what keeps the protocol something other people can
 * host. Stated here rather than fetched, because a default that arrives over
 * the network is a default somebody else can move.
 */
export const DEFAULT_ORIGIN = "https://hub.byollm.cloud";

/**
 * Which upstream `connect` was pointed at — the argument, or the default.
 *
 * Its own function so it can be checked without a network. The test that
 * covered "no argument means the reference hub" did it by *running* connect
 * with no argument, which sent a real pair request to the real hub on every
 * run — tolerable while the hub refused that shape in 400ms, and not
 * tolerable once it started answering: the run hung for a full poll and left
 * a pending code in production behind it.
 *
 * The `--name` guard is the whole of the filter and the reason this is
 * fiddly: without checking `named !== -1`, `named + 1` is `0` when there is no
 * `--name`, so the *URL* gets filtered out and every `connect <url>` quietly
 * goes to the default instead. That shipped once and was caught by the
 * integration test connecting to the hub when it had been told otherwise.
 */
export function connectTarget(args: readonly string[]): string {
  const named = args.indexOf("--name");
  const positional = args.filter(
    (arg, at) =>
      !arg.startsWith("-") &&
      (named === -1 || (at !== named && at !== named + 1)),
  );
  return positional[0] ?? DEFAULT_ORIGIN;
}

/**
 * What this machine calls itself, in the order the answers were given.
 *
 * A flag beats a saved name beats the environment beats the hostname. Every
 * layer is somebody being more specific than the last, and the hostname is
 * what a machine says when nobody has said anything — `todd@Todds-Mac-Studio`
 * is a fine answer and a poor label on an approval screen with three of them.
 */
async function labelFor(
  paths: DaemonPaths,
  flag: string | undefined,
): Promise<string> {
  if (flag !== undefined && flag !== "") return flag.slice(0, 120);
  try {
    const saved = (await readFile(paths.label, "utf8")).trim();
    if (saved !== "") return saved.slice(0, 120);
  } catch {
    // No saved name is the ordinary case, not a problem to report.
  }
  return hostLabel();
}

/**
 * `byollm setup` — byollm_015 Phase 1.
 *
 * Thin on purpose: the conversation lives in `setup.ts` so it can be driven by
 * a test that is not a terminal, and so this file stays a router.
 */
async function commandSetup(
  paths: DaemonPaths,
  args: readonly string[],
  io: CliIo,
  signal?: AbortSignal,
): Promise<ExitCode> {
  const how = setupFlags(args);
  if (typeof how === "string") {
    io.err(`${how}\n${SETUP_USAGE}`);
    return 2;
  }
  if (how.face === "yes") {
    try {
      return await setupWith(paths, io, yesFace(io, how.flags), signal);
    } catch (error) {
      return stoppedOrThrow(error, io);
    }
  }
  const json = how.face === "json";
  const terminal = terminalIo(
    (text) => {
      io.out(text);
    },
    (text) => {
      io.err(text);
    },
    process.stdin,
    /* Under --json the prompts are the records, written by the face; the
       reader is only a line queue, and writes nowhere. */
    json
      ? new Writable({
          write: (_chunk, _encoding, done) => {
            done();
          },
        })
      : process.stdout,
  );
  try {
    if (!json) {
      /* The terminal draws each question record exactly as setup always
         printed it (cloud_016 §2). */
      return await setupWith(paths, io, terminalFace(terminal), signal);
    }
    const face = jsonFace({
      line: (text) => {
        io.out(`${text}\n`);
      },
      err: (text) => {
        io.err(text);
      },
      read: () => terminal.ask(""),
    });
    return await setupWith(
      paths,
      /* What `connect` and `start` print reaches the parent as said lines,
         not as prose in the middle of its record stream. */
      {
        out: (text) => {
          face.out(text);
        },
        err: io.err,
        confirm: () => Promise.resolve(false),
      },
      face,
      signal,
      (command) =>
        runLogin(
          command,
          (text) => {
            io.err(text);
          },
          undefined,
          ["ignore", 2, 2],
        ),
    );
  } catch (error) {
    return stoppedOrThrow(error, io);
  } finally {
    /* An open readline holds stdin, so a command that does not close it does
       not exit — B114. */
    terminal.close();
  }
}

const SETUP_USAGE =
  "usage: byollm setup\n" +
  "       byollm setup --yes [--service <name>]... [--default <name>]\n" +
  "       byollm setup --json\n";

/**
 * `byollm setup`'s flags — cloud_016 §2.
 *
 * `--service` and `--default` answer questions on `--yes`'s behalf, so they
 * mean nothing without it: at a terminal the person answers, and under
 * `--json` the parent does. Refused there rather than ignored, because a flag
 * that is silently dropped reads to its writer as a flag that worked.
 */
export function setupFlags(
  args: readonly string[],
):
  | { readonly face: "terminal" | "json" }
  | { readonly face: "yes"; readonly flags: YesFlags }
  | string {
  let yes = false;
  let json = false;
  const services: string[] = [];
  let defaultService: string | undefined;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at];
    if (arg === "--yes") yes = true;
    else if (arg === "--json") json = true;
    else if (arg === "--service" || arg === "--default") {
      const value = args[at + 1];
      if (value === undefined || value.startsWith("-")) {
        return `${arg} needs a service name.`;
      }
      at += 1;
      if (arg === "--service") services.push(value);
      else if (defaultService !== undefined) return "--default is given once.";
      else defaultService = value;
    } else return `byollm setup does not take ${String(arg)}.`;
  }
  if (yes && json) {
    return "--yes and --json are two ways to answer; give one.";
  }
  if (!yes && (services.length > 0 || defaultService !== undefined)) {
    return "--service and --default answer for --yes, and need it.";
  }
  if (!yes) return { face: json ? "json" : "terminal" };
  return {
    face: "yes",
    flags: {
      ...(services.length > 0 ? { services } : {}),
      ...(defaultService === undefined ? {} : { defaultService }),
    },
  };
}

/**
 * `--yes` stopping at a question it may not answer, said as the stop it is.
 *
 * Exit 1 and the flag named. Both of `--yes`'s stops come before the
 * config is written and before anything pairs — the picker and the default
 * are asked inside `manageServices`, and setup writes only after it returns.
 * `setup-faces.test.ts` holds that: no file, and `run` never called.
 */
function stoppedOrThrow(error: unknown, io: CliIo): ExitCode {
  if (error instanceof NeedsFlag) {
    io.err(
      `\nStopped: ${error.message}\n` +
        "  Nothing was written, and this device was not paired.\n",
    );
    return 1;
  }
  /* A bad line can come after the config is written — the answer to
     "Connect?" is one — so this says what ended input says, no more. */
  if (error instanceof NotAnAnswer) {
    io.err(`\nStopped: ${error.message}\n  Nothing further was done.\n`);
    return 1;
  }
  return endedOrThrow(error, io);
}

/**
 * Input that ran out, reported once rather than as a stack trace — B114.
 *
 * Both screens read a blank line as "keep the default", so an ended stdin must
 * not arrive as `""`: `byollm setup < /dev/null` would then answer every
 * question with its default, pair the device and install a service, on the
 * strength of a file with nothing in it. It stops instead, and says that is
 * what happened.
 */
function endedOrThrow(error: unknown, io: CliIo): ExitCode {
  if (!(error instanceof InputEnded)) throw error;
  io.err(
    "\nStopped: the input ran out before the questions did.\n" +
      "  Nothing further was written. Run this again on a terminal, or\n" +
      "  edit ~/.byollm/config.json by hand.\n",
  );
  return 1;
}

async function setupWith(
  paths: DaemonPaths,
  io: CliIo,
  face: Face,
  signal?: AbortSignal,
  login?: (command: LoginCommand) => Promise<boolean>,
): Promise<ExitCode> {
  const result = await runSetup(
    paths,
    face,
    undefined,
    undefined,
    undefined,
    login,
    /**
     * `connect` and `install`, run in this process — 2026-09-01.
     *
     * Through `runCli` rather than by spawning `byollm` again: a spawn would
     * find whichever binary is on PATH, which on a machine mid-upgrade is not
     * necessarily this one. The wizard finishing the job means *this* build
     * doing it.
     */
    (argv) => runCli([...argv], { paths, io, ...(signal ? { signal } : {}) }),
  );
  return result.wrote || result.services.length > 0 ? 0 : 1;
}

/**
 * `byollm model` — byollm_017 Phase 1.
 *
 * Three shapes, one verb: no service lists nothing useful and says so; a
 * service alone reports what it runs and what its CLI is known to accept; a
 * service and a name probes, then writes.
 */
async function commandModel(
  paths: DaemonPaths,
  args: readonly string[],
  io: CliIo,
): Promise<ExitCode> {
  const [service, model] = args;
  if (service === undefined) {
    io.err(
      "usage:\n" +
        "  byollm services                  every service and the model it runs\n" +
        "  byollm model <service>           one service, and what it accepts\n" +
        "  byollm model <service> <name>    check that model, then use it\n",
    );
    return 2;
  }
  if (model === undefined) {
    const shown = await showModel(paths.config, service, io);
    return shown.code;
  }
  /**
   * The service's own backend, built the way the daemon builds it.
   *
   * This passed `createBackend(id, {})` — the id alone — and an HTTP-class
   * transport throws without its `baseUrl`, so `byollm model <svc> <name>`
   * failed for every Ollama, LM Studio and vLLM service with "openai-http
   * backend requires a baseUrl" before the probe could run. The same hole
   * `backendFor` was written to close for `run`; `setup` already goes through
   * it. Read once here, for the verifier and the memory guard both.
   */
  const loaded = await loadConfig(paths.config).catch(() => undefined);
  const configured = loaded?.config.services[service];
  const set = await setModel(
    { configPath: paths.config, service, model },
    io,
    backendVerifier((id) =>
      backendFor({ type: id, baseUrl: configured?.baseUrl }),
    ),
    /**
     * The memory guard on the owner's own command — B106.
     *
     * Wired here for the same reason `readMemory` and `spawnServer` are wired
     * on the Runner and nowhere else: this is the process that is about to
     * load a model, and a seam nobody passes is a guard that does not exist.
     *
     * The configured floor comes from the same config the gate reads for a
     * job — `minAvailableMemoryBytes`, one value, one meaning, whoever asked.
     */
    async (backendId) => {
      if (loaded === undefined) return { ask: false };
      const { memory, pressure } = await readHostMemory();
      return modelLoadQuestion({
        backendId,
        baseUrl: configured?.baseUrl,
        model,
        memory,
        pressure,
        floorBytes: loaded.config.minAvailableMemoryBytes,
      });
    },
    io.confirm,
  );
  return set.code;
}

async function commandConnect(
  paths: DaemonPaths,
  args: readonly string[],
  io: CliIo,
  signal?: AbortSignal,
): Promise<ExitCode> {
  // `--name` may appear before or after the URL: somebody typing this for the
  // first time should not have to learn an argument order.
  const named = args.indexOf("--name");
  const name = named === -1 ? undefined : args[named + 1];
  if (named !== -1 && (name === undefined || name.startsWith("-"))) {
    io.err("usage: byollm connect [<url>] [--name <name>]\n");
    return 2;
  }
  // Guarded on `named !== -1`, and the guard is the whole of this comment.
  // Without it `named + 1` is `0` when there is no `--name`, so the *URL* is
  // filtered out and every `connect <url>` quietly goes to the default
  // instead. The integration test — the only one that runs the real binary —
  // is what caught it, by connecting to the hub when it had been told
  // otherwise.
  const origin = normalizeOrigin(connectTarget(args));

  /**
   * The stored credential IS the device — ruled 2026-09-02 (byollm_016).
   *
   * This used to say "already paired with …" and then ask `Pair again?`, and
   * a yes ran the whole ceremony: new code, new approval, new fingerprint
   * compare. Two things were wrong with it.
   *
   * The first is that the ceremony could not succeed. The dashboard inserts a
   * device row keyed on the fingerprint of this machine's identity key, and
   * that key is stable — `DeviceIdentity` mints one only when the file is
   * absent. So re-pairing the same machine hits the unique index, comes back
   * `23505`, and the screen says "that device's keys are already registered
   * on an account". The daemon, meanwhile, polls until the code expires. The
   * flow's happy path was a dead end.
   *
   * The second is worse and is why this is ruled rather than tidied: **a
   * ceremony repeated becomes a habit, and a habit is not a comparison.** The
   * fingerprint check is load-bearing precisely because it is rare. Asking
   * for it on every routine re-run trains the person to approve without
   * looking, which is a security regression wearing a UX complaint.
   *
   * So the credential is presented first. Found is not works, so it is
   * *probed* rather than assumed — one real signed heartbeat, which is the
   * same call this daemon makes every ten seconds anyway. The hub recognising
   * it is a session, not a ceremony.
   */
  const existing = await (async () => {
    const pairings = new Pairings(paths.pairings);
    await pairings.load();
    return pairings.get(origin);
  })();

  const { loaded, ingress, budgets, spend, spentGrants } = await context(paths);

  for (const problem of loaded.problems) {
    io.err(`config: ${problem.where}: ${problem.message}\n`);
  }

  const client = new ProtocolClient({ origin });
  const runner = new Runner({
    client,
    runnerId: "pending",
    owner: "pending",
    daemonVersion: DAEMON_VERSION,
    loaded,
    budgets,
    spend,
    spentGrants,
    ingress,
    imageProbes: fileImageProbeStore(paths.imageProbes),
  });

  // Daemon start: the one place a canary runs. `#tick()` calls this with no
  // options, so the polling loop never spends a call.
  const capabilities = await runner.detectCapabilities({ canary: true });
  // The daemon is the process that probes; `byollm status` is the process that
  // reports. This is the only thing that connects them.
  await writeServiceStates(paths.serviceStates, runner.serviceStates);

  /**
   * Zero healthy backends is a warning, not a refusal — cloud_002, ruled
   * 2026-08-21.
   *
   * This used to return 1. The stated reason was that "pairing while
   * advertising nothing would produce a runner that silently never receives
   * work", and the invariant does not hold: a paired daemon whose model server
   * dies an hour later is already in exactly that state, and the daemon
   * handles it by not advertising. The refusal guarded t=0 only.
   *
   * The real requirement is never to *silently* receive no work, and the
   * answer to silence is loudness. So identity first, capability second: the
   * fingerprint comparison is the moment that matters and the machine
   * appearing on the page is the reward; the model server is the follow-up.
   * The runtime already declines to claim at zero capabilities, so nothing
   * routes here until a route goes healthy — and then it starts on its own,
   * with no second pairing.
   */
  /**
   * What the probe learned, not how many survived it.
   *
   * "0 backends are healthy" is true of a machine with no CLI installed and
   * of a machine whose subscription token expired last week, and those want
   * opposite actions from the person reading it. The canary already knew
   * which — it ran, it failed, the route was dropped — and this sentence
   * threw the answer away, so somebody paired a machine, watched it advertise
   * nothing, and had to go and find out why from a job that failed later.
   */
  {
    const lines = renderServices(
      runner.serviceStates,
      await labelFor(paths, name),
    );
    if (lines.length > 0) io.out(`\nservices\n${lines.join("\n")}\n`);
  }
  // Kept for `byollm status`, which is a different process and must not spend
  // a model call of its own to answer "how are my services".
  await writeServiceStates(paths.serviceStates, runner.serviceStates);

  if (capabilities.length === 0) {
    io.err(
      "\nNothing will route to this device yet.\n" +
        "Pairing anyway — work starts arriving on its own once a service can\n" +
        "answer. `byollm status` says where each one stands.\n",
    );
  }

  /**
   * Present the stored credential, and see whether the hub still knows it.
   *
   * Placed after detection so the heartbeat carries this device's real
   * capabilities: a reconnect that also refreshes what the hub knows is worth
   * more than one that only says hello, and `connect` has already paid for
   * the probe by this point.
   *
   * The three outcomes are deliberately not two.
   *
   * - Accepted: a session. Print what it reconnected as and stop. Nothing on
   *   the dashboard changes, and no fingerprint is compared, because nothing
   *   about this device's identity is new.
   * - Refused by name — revoked, or a runner this hub does not know: the
   *   credential is genuinely spent, and pairing is the right next step. Said
   *   out loud first, because "we are pairing again" needs a reason.
   * - Could not ask: **not a refusal.** An unreachable hub, a timeout, a
   *   clock too far off. Falling through to a ceremony here would ask
   *   somebody to re-approve a machine over a wifi problem, and would mint a
   *   pairing attempt that cannot land anyway. This is the same law as the
   *   control plane's polls and the release gate's exit 4: an unreadable
   *   answer is not a negative answer.
   */
  if (existing !== undefined) {
    const identity = new DeviceIdentity(paths.keys);
    const asStored = client.withIdentity({
      runnerId: existing.runnerId,
      sign: (input) => identity.signRequest(input),
    });
    io.out(`\nChecking this device's existing connection to ${origin}\n`);
    try {
      await asStored.heartbeat({
        runnerId: existing.runnerId,
        daemonVersion: DAEMON_VERSION,
        capabilities,
        activeLeases: [],
        /* Required by HeartbeatRequest, which is `.strict()`, so it is sent
           and not dropped: a daemon that stops sending a required field is
           rejected by every hub that has not been upgraded in lockstep. The
           field itself dies at the 0.1.0 protocol cut with the aliases —
           B044 — where one publish moves both sides at once. */
      });
      const when = new Date(existing.pairedAt).toISOString().slice(0, 10);
      io.out(
        `\n  Connected as ${await labelFor(paths, name)} (paired ${when}).\n` +
          `  Nothing to approve — this device was already known here.\n`,
      );
      return 0;
    } catch (error) {
      const spent =
        error instanceof ClientError &&
        (error.kind === "revoked" || error.kind === "unauthorized");
      if (!spent) {
        const detail = error instanceof Error ? error.message : String(error);
        io.err(
          `\n  Could not check this device's connection to ${origin}.\n` +
            `  ${detail}\n\n` +
            `${wrap(
              "  This device is still paired and nothing was changed. That is " +
                "not the same as being refused, so it has not been re-paired: " +
                "try again when the connection is back.",
            )}\n`,
        );
        return 1;
      }
      io.out(
        `\n${wrap(
          `  This device's pairing with ${origin} is no longer accepted ` +
            `(${error instanceof ClientError ? error.kind : "refused"}), so ` +
            `it needs approving again.`,
        )}\n`,
      );
    }
  }

  io.out(`\nConnecting to ${origin}\n`);

  /**
   * An unreachable hub is a sentence, not a stack trace.
   *
   * `connect` used to return before this line whenever no backend was healthy,
   * so the unreachable-upstream path was mostly unreached — and it throws a
   * `ClientError` that nothing caught. Now that pairing proceeds at zero
   * capabilities, this is the ordinary failure for somebody offline, on a
   * captive-portal wifi, or pointed at a hub that is down.
   */
  /**
   * This machine's own fingerprint, printed *with* the code.
   *
   * The approval screen says "this must match the fingerprint `byollm connect`
   * printed on that machine" — and it did not print one. Todd found it the
   * only way anybody could: standing at the screen with nothing to compare
   * against.
   *
   * A comparison with one side missing is not a weaker ceremony, it is
   * theatre: the person clicks approve because the flow expects them to, and
   * the check the whole trust model rests on has quietly become a formality.
   * The keys are already in hand here — this is the moment to say so.
   */
  const deviceIdentity = await new DeviceIdentity(paths.keys).publicIdentity(
    Date.now(),
  );

  let result: Awaited<ReturnType<typeof connect>>;
  try {
    result = await connect({
      client,
      daemonVersion: DAEMON_VERSION,
      label: await labelFor(paths, name),
      capabilities,
      device: deviceIdentity,
      onCode: (info) => {
        const minutes = Math.max(
          1,
          Math.round((info.expiresAt - Date.now()) / 60_000),
        );
        /**
         * Numbered steps, because this is the one moment the daemon needs
         * somebody to go and do something.
         *
         * It printed a URL and a code as two labelled values, which reads as
         * status rather than as instruction — Todd, who designed the flow,
         * watched his own code expire waiting for the terminal to do
         * something. If the author sits still, everybody sits still.
         *
         * "Enter" rather than "find the button": where the code goes is the
         * dashboard's problem, and the approval URL carries whatever it needs
         * to open on the right screen. A step here naming a button would be a
         * step that goes stale the first time the page is redesigned.
         *
         * The code itself is highlighted — ux 09-03. Numbering the steps was
         * not enough on its own: step 2 holds the only value somebody has to
         * carry to another window, and it sat in a line that looked exactly
         * like the two around it. The emphasis wraps the code and not the
         * label, and it is absent the moment this is not a terminal, so a
         * piped transcript still holds a code somebody can paste.
         */
        io.out(
          `\n  Your steps:\n` +
            `    1) Open:       ${info.verificationUrl}\n` +
            `    2) Enter code: ${emphasise(info.userCode, terminalContext())}   ` +
            `(expires in ${String(minutes)} minutes)\n` +
            `    3) Check the screen shows this device's fingerprint, ` +
            `then approve:\n\n` +
            `       ${fingerprint(deviceIdentity.identity)}\n\n` +
            `  waiting for approval…`,
        );
      },
      onPoll: () => {
        io.out(".");
      },
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    io.err(
      `\n  Could not pair with ${origin}.\n  ${detail}\n\n` +
        `  Check the URL and your connection, then try again. Nothing was ` +
        `changed on this device.\n`,
    );
    return 1;
  }

  if (!result.ok) {
    io.out(`\n\n  ${result.message}\n`);
    return 1;
  }

  const pairings = new Pairings(paths.pairings);
  await pairings.load();
  reportSkipped(pairings, io);
  await pairings.put(result.pairing);

  /**
   * And the supervisor hears about it too — B207.
   *
   * Pairing is the fact the box supervisor now keys its retry on: an unpaired
   * daemon is left idle rather than respawned every minute. So `connect` has
   * to speak as loudly as `setup` does, or a device paired this way would sit
   * idle until something else happened to signal.
   */
  tellSupervisor();

  /**
   * The mark is cleared by the thing that fixes it.
   *
   * A revoked device that re-pairs is not revoked, and a mark that outlived
   * its own remedy would be a machine told it cannot serve while it serves —
   * the same class of lie as a status line that outlives the consent it
   * reports.
   *
   * Written through the health file's own writer so the rest of the record
   * survives: this clears one field, it does not reset what the daemon knows
   * about its upstream.
   */
  await clearRevokedMark(paths.health);

  io.out(` paired as ${result.pairing.ownerLabel ?? result.pairing.owner}\n`);
  // The keys this machine just pinned, printed where somebody can still
  // compare them. The approval happened in a browser, so this is the first
  // moment the two ends of that decision are visible on the same screen —
  // and a pin nobody can see is a pin nobody checks. Sites that arrive
  // *later* get the same treatment through `byollm sites`, where they wait
  // for an answer rather than being pinned (V1-1).
  // One line, not two. A site's id in this file *is* its fingerprint —
  // `keyId` and `fingerprint` are the same function, and `runner.ts` refuses
  // any entry where they disagree — so printing both stuttered the same
  // string twice and read as two facts to check against each other.
  //
  // Derived from the pinned key rather than taken from the map key: the value
  // on screen should be computed from the material it describes, so what
  // somebody compares by eye is the key itself and not a label beside it.
  /**
   * Labelled, and labelled as *not this device* — ruled 2026-09-03.
   *
   * These printed bare, indented, immediately under "paired as <id>". Todd
   * read them as a second fingerprint for this machine and asked what he was
   * meant to compare them against.
   *
   * Nothing, is the answer: they are the keys of the sites this pairing
   * covers. But the question was the right one to ask, on the one screen
   * where a fingerprint comparison is the whole security model. An unlabelled
   * fingerprint there invites a comparison nobody defined, and a person who
   * compares the wrong pair once and finds no match learns that the
   * comparison is noise.
   *
   * `pinned:` is the word `byollm status` already uses for the same list —
   * one vocabulary — and the heading says whose keys these are.
   */
  const pinned = Object.values(result.pairing.sites);
  if (pinned.length > 0) {
    io.out(
      `   sites this pairing covers — site keys, not this device's ` +
        `fingerprint:\n`,
    );
    for (const site of pinned) {
      io.out(`     pinned: ${fingerprint(site.identity)}\n`);
    }
  }
  /* Nothing pinned yet is the normal first install: you pair before you have
     connected anything, because there is nothing to connect a site to
     beforehand. Said out loud so the empty list reads as a step remaining
     rather than as something having gone wrong — and so nobody waits for work
     that has no reason to arrive. */
  if (Object.keys(result.pairing.sites).length === 0) {
    io.out(
      `   no sites yet — connect one in your dashboard and its first job\n` +
        `   will arrive here, with its fingerprint, for you to see.\n`,
    );
  }
  /**
   * Pairing is a ceremony, not a service — ruled 2026-09-01.
   *
   * This ended by calling `runLoop`, so `byollm connect` pinned the keys and
   * then sat in the foreground forever running jobs. Two costs, and the
   * second is the one that mattered on a walk:
   *
   * Somebody who ran it in a terminal they then closed had a device that was
   * paired and not running, with nothing on screen having said the two were
   * different things. And somebody who left it open had a "daemon" that
   * survived exactly as long as that window — no supervisor, no restart, no
   * log — which looks identical to a healthy install until the laptop sleeps.
   *
   * Running is `run`'s job in the foreground and `install`'s as a service.
   * So this ends, and says which of the two to do next.
   */
  io.out(
    `\nPaired. Nothing is running yet — pairing and running are separate:\n` +
      `  byollm start       keep it running in the background (recommended)\n` +
      `  byollm run         run in this terminal, Ctrl-C to stop\n`,
  );

  return 0;
}

// -- run ---------------------------------------------------------------------

async function commandRun(
  paths: DaemonPaths,
  args: readonly string[],
  io: CliIo,
  signal?: AbortSignal,
  pollMs = PARK_POLL_MS,
  /* Both from one answer — B213. `isTTY` is true inside a box because the Pod
     gives the console a tty, so these two expressions had the supervised
     daemon asking a human who was not there and reporting itself unsupervised.
     See {@link howItRuns}. */
  supervised = howItRuns().supervised,
  interactive = howItRuns().interactive,
  preflightOptions: {
    platform?: NodeJS.Platform;
    verify?: (config: {
      readonly type: BackendId;
      readonly model: string;
      readonly baseUrl?: string | undefined;
    }) => Promise<{
      readonly answers: boolean | undefined;
      readonly detail?: string | undefined;
      readonly failure?: BackendErrorCode | undefined;
    }>;
    login?: (command: LoginCommand) => Promise<boolean>;
    ask?: (question: string) => Promise<string>;
  } = {},
  service: ServiceIo = defaultServiceIo(),
  after?: After,
): Promise<ExitCode> {
  /**
   * No url — byollm_020.
   *
   * `run <url>` meant "serve only this one app", which nobody wanted and
   * everybody misread: the url in `connect <url>` is where you pair, and the
   * same shape here read as "point the daemon at this address". Two commands
   * taking a url, one of which does not mean what it looks like, is the
   * confusion this audit is for. Serving every paired app is the whole job.
   */
  /**
   * One flag, and it is a statement — decision #8404 part 4.
   *
   * `--supervised <name>` is how a supervisor that is not systemd, launchd or
   * Task Scheduler says so: the box's PID 1 passes it. It is recorded with
   * this run's pid for `status`, `start` and `stop` to read later, from other
   * processes, and it settles B213's question the same way
   * `BYOLLM_SUPERVISOR_PID` does — told, not guessed: supervised, and nobody
   * here to answer a prompt.
   */
  let keptRunningBy: string | undefined;
  if (args[0] === "--supervised" && args.length === 2) {
    keptRunningBy = supervisorName(args[1] ?? "");
    if (keptRunningBy === undefined) {
      io.err(
        "byollm run --supervised needs the name of what keeps it running, " +
          'e.g. byollm run --supervised "this box".\n',
      );
      return 2;
    }
    supervised = true;
    interactive = false;
  } else if (args.length > 0) {
    io.err(
      `byollm run takes no arguments, and got ` +
        `${args.map((arg) => JSON.stringify(arg)).join(" ")}.\n\n` +
        `  byollm run                 serve every app this device is paired with\n` +
        `  byollm run --supervised <name>   the same, kept running by <name>\n` +
        `  byollm connect ${args[0] ?? "<url>"}   pair with an app\n` +
        `  byollm sites               which sites this device serves\n`,
    );
    return 2;
  }

  /**
   * Asked before anything serves — B047, the half `run` did not have at all.
   *
   * `signedOutLines` had exactly one caller and it was `start`, so somebody
   * running the foreground daemon — which on Windows is the path that
   * reliably works — got no signed-out surface whatsoever. Kevin ran it
   * signed out and watched a serving line for services that could not serve.
   *
   * Outside the loop: the loop re-enters on re-pairing, and asking again
   * there would be asking a question nobody's answer had changed.
   */
  /* Written before anything can fail, so a supervised daemon that exits on
     its first tick is still recorded as supervised: the supervisor will start
     it again, and `start` must not install a second one in the meantime. */
  if (keptRunningBy === undefined) {
    await forgetKeptRunningByIfGone(paths.supervisor);
  } else {
    await writeKeptRunningBy(paths.supervisor, {
      by: keptRunningBy,
      pid: process.pid,
      at: Date.now(),
    });
  }

  /* The last line of an update's account — #9594. If the daemon before this
     one installed an update and exited for it, this is the process that can
     say what came up. First, before preflight or pairings can park or end
     this run: a daemon that cannot serve is still the version it is. The log
     is opened for this one append, so a config being edited cannot stop it;
     retention is not this instance's business. */
  await announceArrival({
    path: paths.lastUpdate,
    running: DAEMON_VERSION,
    journal: updateJournal({
      err: (text) => {
        io.err(text);
      },
      ingress: new IngressLog({
        path: paths.ingressLog,
        communityPromptDays: 0,
        keepSelfPrompts: false,
      }),
    }),
  });

  /* A daemon is starting, so whatever stopped the last one is over. */
  await clearAppRemoved(paths.appRemoved);

  /**
   * The BYOLLM app's daemon notices the app is gone — #11051.
   *
   * Started here, before preflight and pairings can park or end the run, so
   * a parked daemon checks too, and it runs beside the work rather than in
   * front of it: an app that is there costs nothing, and one that is
   * missing is looked for again a minute later before anything is done.
   * Not under `--supervised`, which is a hosted box's own supervisor and
   * never the app's.
   *
   * `appGone` is aborted only once the start-at-login entry has been
   * removed — Todd's order on #10663 — and it is what ends the run.
   */
  const plan = servicePlan(serviceTarget(paths, service));
  const appGone = new AbortController();
  const runOver = new AbortController();
  const watching =
    keptRunningBy === undefined
      ? watchForTheApp({
          notePath: paths.appNote,
          platform: service.platform,
          self: { execPath: service.execPath, scriptPath: service.scriptPath },
          say: (line) => {
            io.err(`${line}\n`);
          },
          signal:
            signal === undefined
              ? runOver.signal
              : AbortSignal.any([signal, runOver.signal]),
          ...(after === undefined ? {} : { after }),
          removeEntry: async (note) => {
            const result = await removeLoginEntry(plan, service.run);
            for (const line of result.said) io.err(`app note: ${line}\n`);
            if (!result.removed) return false;
            await writeAppRemoved(paths.appRemoved, {
              format: 1,
              app: note.app,
              at: Date.now(),
            }).catch(() => undefined);
            io.err(
              `app note: the start-at-login entry is removed (${plan.unitPath}). ` +
                `This daemon is stopping because the BYOLLM app was removed. ` +
                `Your config, keys and pairings are untouched in ${paths.root}.\n`,
            );
            appGone.abort();
            return true;
          },
        })
      : Promise.resolve("not-watching" as const);

  try {
    const outcome = await serveUntilDone(
      paths,
      io,
      signal,
      pollMs,
      supervised,
      interactive,
      preflightOptions,
      keptRunningBy,
      appGone.signal,
      { execPath: service.execPath, scriptPath: service.scriptPath },
    );
    if (!appGone.signal.aborted) return outcome;
  } finally {
    runOver.abort();
    await watching;
  }

  /* The entry is gone and the work is shut down; now the process ends. On a
     Mac that is the bootout, which launchd answers with SIGTERM to this
     process — nothing is left to do after it, and launchctl, inside this
     job, may not live to return. */
  const endSelf = plan.fromInside?.endSelf;
  if (endSelf !== undefined) {
    io.err(`app note: stopping: ${endSelf.join(" ")}\n`);
    const ended = await service.run(endSelf).catch(() => ({
      code: 127,
      output: "",
    }));
    if (ended.code !== 0) {
      io.err(
        `app note: ${endSelf.join(" ")} did not end this daemon` +
          `${ended.output.trim() === "" ? "" : ` — ${ended.output.trim()}`}. ` +
          `Its start-at-login entry is gone, so nothing starts it at the next login.\n`,
      );
    }
  }
  return 0;
}

/**
 * Preflight, then serve until the run ends — `commandRun`'s body, apart so
 * the app check can wrap it in one `try`.
 */
async function serveUntilDone(
  paths: DaemonPaths,
  io: CliIo,
  signal: AbortSignal | undefined,
  pollMs: number,
  supervised: boolean,
  interactive: boolean,
  preflightOptions: Parameters<typeof preflightFor>[3],
  keptRunningBy: string | undefined,
  appGone: AbortSignal,
  /** Which Node and program this is, for the heartbeat — #11052. */
  self: { readonly execPath: string; readonly scriptPath: string },
): Promise<ExitCode> {
  await preflightFor(paths, io, interactive, preflightOptions);

  /*
   * Re-entered, not run once, so that re-pairing can end a park.
   *
   * The pairings are read inside the loop for the same reason: the file is
   * how another process hands this one the news, and a parked daemon that
   * kept its first reading would come back to serve exactly the nothing it
   * parked over.
   */
  for (;;) {
    const pairings = new Pairings(paths.pairings);
    await pairings.load();
    reportSkipped(pairings, io);

    const origins = pairings.list().map((pairing) => pairing.origin);

    const outcome =
      origins.length === 0
        ? // The branch Todd's service log repeated all evening, for a machine
          // that was paired and had been revoked. It is the *first* of two
          // that can find nothing to serve, and it was the one being reached
          // — which is why the decision lives in one function now rather than
          // beside each `return`.
          await nothingToServe(
            paths,
            io,
            signal === undefined ? appGone : AbortSignal.any([signal, appGone]),
            supervised,
            [],
            pollMs,
          )
        : await runLoop(
            paths,
            origins,
            io,
            signal,
            supervised,
            pollMs,
            keptRunningBy,
            appGone,
            self,
          );

    if (appGone.aborted) return 0;
    if (outcome !== "repaired") return outcome;
    io.err("re-paired — this device is returning to service.\n");
  }
}

/**
 * Say so when a pairing row could not be read — cloud_008 §2.3a.
 *
 * `load` skips what it cannot parse instead of discarding the whole file, and
 * a skip nobody mentions is the same silence in a smaller box: the user would
 * see one connection missing and no reason for it. Named on stderr, by origin
 * and failing field, never by value — a pairing row holds pinned keys.
 */
function reportSkipped(pairings: Pairings, io: CliIo): void {
  for (const row of pairings.skipped) {
    io.err(
      `could not read the pairing for ${row.origin} (${row.problem}) — ` +
        "it was skipped; re-pair with `byollm connect` to restore it\n",
    );
  }
  // Ours to explain, not theirs to fix — so `out`, not `err`.
  for (const notice of pairings.retired) {
    io.out(`note: ${notice}\n`);
  }
}

/**
 * The allowlist file, retired out loud — Amendment I.
 *
 * A file full of names this device used to honour, that it now ignores, is
 * the worst possible state to leave silently: the entries stay on disk
 * reading like grants, and the person who wrote them has no way to learn they
 * stopped meaning anything. Pre-1.0 gives us the liberty to delete the
 * machinery; it does not give us the liberty to delete it quietly.
 *
 * So this reads what is there, says whose access ended and where that
 * decision lives now, and removes the file — once. Reported at `status` and
 * at the start of a run, which are the two places somebody is looking.
 *
 * It names the people. "3 entries were retired" is a count; the point of the
 * notice is that somebody can recognise a name and go re-add them in the one
 * place that can now authorise it.
 */
async function retireAllowlist(paths: DaemonPaths, io: CliIo): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(paths.allowlist, "utf8");
  } catch {
    return;
  }

  const names = new Set<string>();
  try {
    const parsed: unknown = JSON.parse(raw);
    const entries = (parsed as { entries?: unknown }).entries;
    if (Array.isArray(entries)) {
      for (const entry of entries as { owner?: unknown; origin?: unknown }[]) {
        if (
          typeof entry.owner === "string" &&
          typeof entry.origin === "string"
        ) {
          names.add(
            `${stripControlChars(entry.owner)} on ${stripControlChars(entry.origin)}`,
          );
        }
      }
    }
  } catch {
    // Unreadable is still retired. The file goes either way, and saying so
    // without a list is better than saying nothing because a parse failed.
  }

  io.out(
    `\n${wrap(
      "note: this device used to keep its own list of people allowed to use " +
        "it. That list is gone — it could never check the names on it, so it " +
        "only ever agreed with whoever was asking.",
    )}\n`,
  );
  for (const name of [...names].sort()) {
    io.out(`  no longer allowed here: ${name}\n`);
  }
  io.out(
    `${wrap(
      names.size > 0
        ? "Add them again from your team page, where a relay can actually " +
            "verify who they are."
        : "Membership lives with your relay now, and arrives one signed grant " +
            "at a time.",
    )}\n`,
  );
  await rm(paths.allowlist, { force: true });
}

/**
 * What a run ended as: an exit code, or the news that it should start again.
 *
 * `"repaired"` is not an exit. A parked daemon that sees its revocation
 * undone has to go back and build the runners it never built, and the only
 * honest way to say that in a return type is a value that is not a code.
 */
type ServeOutcome = ExitCode | "repaired";

/**
 * There is nothing to serve, and why that is decides everything after it.
 *
 * Two call sites reach this — no pairings at all, and pairings that all
 * skipped — and before tonight each wrote its own sentence. One of them said
 * "No apps are paired yet" to a machine that was paired and revoked. Todd read
 * it on repeat in his service log while launchd restarted the daemon behind
 * it.
 *
 * ## Three decisions, and they are separable
 *
 * **What is true.** Empty-because-revoked and empty-because-never-paired are
 * different facts. Both remedies happen to be `connect`, which is exactly why
 * the wrong sentence survived so long: it sent people somewhere useful by
 * luck, and read as "your setup never finished" to somebody whose setup
 * finished weeks ago.
 *
 * **What to say.** The ruled sentence for the first, the connect instructions
 * for the second.
 *
 * **Whether to exit.** Exiting invites a supervisor to start us again, and
 * launchd obliges every ten seconds: boot, refused, exit, boot — each turn a
 * request the hub answers only to say no again. Revocation is not transient
 * and no backoff makes hammering it correct, so under a supervisor the
 * process stays up, marked, serving nothing. Interactively it exits, because
 * somebody who typed `byollm run` wants their prompt back and a command that
 * hangs after explaining itself is its own small cruelty.
 */
async function nothingToServe(
  paths: DaemonPaths,
  io: CliIo,
  signal?: AbortSignal,
  supervised = !process.stdout.isTTY,
  /** What we were asked to serve; empty means "whatever is paired". */
  origins: readonly string[] = [],
  pollMs = PARK_POLL_MS,
): Promise<ServeOutcome> {
  const mark = await revokedMark(paths.health);
  if (mark === undefined) {
    io.err(
      "No app is paired, so there is nothing to serve — this device will " +
        "appear on rosters and answer nothing.\n" +
        "  byollm connect <url>   pair this device\n" +
        "  byollm status          what this device believes right now\n",
    );
    return 2;
  }

  io.err(
    `${REVOKED_SENTENCE}.\n` +
      `  ${mark.origin} no longer accepts this device's credential, so ` +
      `there is nothing to serve.\n` +
      revokedRemedy(mark.origin, supervised),
  );
  if (!supervised) return 2;
  return (await parkedUntilRepaired(paths, origins, signal, pollMs))
    ? "repaired"
    : 0;
}

/**
 * How often a parked daemon asks whether the remedy has been applied.
 *
 * Slow is about not spinning, and nothing else: this reads two local files
 * and never speaks to the hub, so the reason the rest of this daemon backs
 * off — do not hammer somebody else's server — has no force here. What sets
 * the number is the person: they run `byollm connect`, they are told the
 * service comes back on its own, and this is how long they watch a dark
 * machine before that sentence starts to look like a lie.
 */
const PARK_POLL_MS = 15_000;

/** Resolves `true` if the wait was cut short by the signal. */
function sleepOrAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(false);
    }, ms);
    // Declared after the timer it clears, and used only from a callback that
    // cannot run before this line — the alternative is a `let` that lint
    // rightly objects to.
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Wait, parked, until the revocation is undone — or until we are stopped.
 *
 * The gap this closes: a revoked daemon under a supervisor stayed up holding
 * nothing but its abort signal. `byollm connect` runs in a *different*
 * process; it clears the mark and writes the pairing, says "paired", and had
 * no way at all to reach the waiter. The machine stayed dark until somebody
 * restarted it by hand, having been given no reason to think they needed to.
 *
 * **A poll may promote, never demote** — the rule the hub's pollers already
 * follow, turned on the daemon's own state. This only ever moves parked to
 * serving. It cannot park a serving daemon, and a read that fails is not an
 * answer: `revokedMark` returning `undefined` on an unreadable health file
 * would be indistinguishable from a cleared mark, so promotion also requires
 * a pairing to be present and readable. Two facts have to agree before this
 * wakes anything up.
 *
 * Returns `true` when the caller should go back and serve.
 */
async function parkedUntilRepaired(
  paths: DaemonPaths,
  origins: readonly string[],
  signal: AbortSignal | undefined,
  pollMs: number,
): Promise<boolean> {
  for (;;) {
    if (await sleepOrAbort(pollMs, signal)) return false;
    if ((await revokedMark(paths.health)) !== undefined) continue;

    const pairings = new Pairings(paths.pairings);
    await pairings.load();
    // An empty `origins` is `byollm run` with no argument — any pairing will
    // do, because any pairing is what it would have served.
    const served = pairings
      .list()
      .some(
        (pairing) => origins.length === 0 || origins.includes(pairing.origin),
      );
    if (served) return true;
  }
}

/**
 * The startup line — B037, and #8404's supervisor in it.
 *
 * "Ctrl-C to stop" is advice for a person at a terminal. A daemon a
 * supervisor keeps running has nobody at its terminal, and the person reading
 * its log needs to know the opposite: that stopping it is the supervisor's
 * business, not a keypress.
 */
export function servingLine(
  label: string,
  origins: string,
  keptRunningBy?: string,
): string {
  return (
    `serving as ${label} — ${origins}.\n` +
    `Which sites may send work is enabled from your dashboard. ` +
    (keptRunningBy === undefined
      ? `Ctrl-C to stop.\n`
      : `Kept running by ${keptRunningBy} (--supervised).\n`)
  );
}

async function runLoop(
  paths: DaemonPaths,
  origins: readonly string[],
  io: CliIo,
  signal?: AbortSignal,
  /**
   * Is something restarting us if we exit?
   *
   * A TTY, because that is the difference that matters and it needs no
   * configuration to be true on machines installed before this existed:
   * launchd, systemd and Task Scheduler all run us without one, and a person
   * at a prompt always has one. The cost is that `byollm run | tee log`
   * interactively looks supervised — it would wait rather than return, on a
   * revoked machine, which is the same thing the supervisor case wants and a
   * Ctrl-C away from over.
   *
   * Injected so the tests can be either.
   */
  supervised = !process.stdout.isTTY,
  pollMs = PARK_POLL_MS,
  /** What `--supervised` named, for the startup line. */
  keptRunningBy?: string,
  /**
   * The BYOLLM app was removed and the start-at-login entry with it — #11051.
   * Ends the run the way a stop does, without taking over the process's
   * signals the way an absent `signal` does.
   */
  appGone?: AbortSignal,
  /** Which Node and program this is, for the heartbeat — #11052. */
  self?: { readonly execPath: string; readonly scriptPath: string },
): Promise<ServeOutcome> {
  /* One line, only when the state directory has actually moved — B205 item 2.
     Silent on a box (the supervisor states BYOLLM_HOME to this same default)
     and on any normal machine, so it speaks only in the case that is a bug. */
  const moved = overriddenRootNotice(paths.root);
  if (moved !== undefined) io.out(`${moved}\n`);

  const { loaded, ingress, budgets, spend, spentGrants } = await context(paths);
  /* Every update's account, in the service log and in `byollm logs` — #9594. */
  const journal = updateJournal({
    err: (text) => {
      io.err(text);
    },
    ingress,
  });
  const identity = new DeviceIdentity(paths.keys);
  const pairings = new Pairings(paths.pairings);
  await pairings.load();
  reportSkipped(pairings, io);
  await retireAllowlist(paths, io);

  const controller = new AbortController();
  signal?.addEventListener(
    "abort",
    () => {
      controller.abort();
    },
    { once: true },
  );
  /*
   * An abort that already happened fires no listener.
   *
   * Registering was the whole of the wiring, so a signal aborted before this
   * line — a caller that stops us during startup, or the re-entry after a
   * park, where the stop can land between the decision to serve and the
   * setup that serves — started a full polling loop that nothing could ever
   * stop. `AbortSignal` is a latch, not an event: it has to be read as well
   * as subscribed to.
   */
  if (signal?.aborted === true) controller.abort();
  appGone?.addEventListener(
    "abort",
    () => {
      controller.abort();
    },
    { once: true },
  );
  if (appGone?.aborted === true) controller.abort();
  const runners: Runner[] = [];
  /**
   * The newest version the update authority has named — B053, B360.
   *
   * Only built when the owner turned updates on: an offer to a machine that
   * will not take one is not worth a line in its log.
   */
  const inbox = loaded.config.autoUpdate
    ? offerInbox({
        authority: normalizeOrigin(
          loaded.config.updateAuthority ?? DEFAULT_ORIGIN,
        ),
        hasControlPlane: (origin) =>
          pairings.get(origin)?.controlPlanePublic !== undefined,
        report: journal.say,
      })
    : undefined;

  for (const origin of origins) {
    const pairing = pairings.get(origin);
    if (!pairing) {
      io.err(`not paired with ${origin}\n`);
      continue;
    }
    const runner = new Runner({
      client: new ProtocolClient({
        origin,
        identity: {
          runnerId: pairing.runnerId,
          sign: (input) => identity.signRequest(input),
        },
      }),
      runnerId: pairing.runnerId,
      owner: pairing.owner,
      // What this pairing pinned, if it pinned one — Amendment G. A pairing
      // made before roster sync existed has none, so it holds no roster and
      // says so; re-pairing is what installs it.
      ...(pairing.controlPlanePublic === undefined
        ? {}
        : { controlPlanePublic: pairing.controlPlanePublic }),
      // Only the long-running daemon records health. The short-lived commands
      // that also build a Runner — `connect`, `services` — would otherwise
      // write a count from one attempt, which says nothing about how the
      // daemon that actually runs is getting on.
      healthPath: paths.health,
      heartbeatPath: paths.heartbeat,
      /* The Node this daemon runs on, so `status` can tell the app's own
         Node from a person's — #11052. */
      ...(self === undefined
        ? {}
        : { heartbeatFrom: { ...self, node: process.versions.node } }),
      /* One store for every pairing's runner and for `start` and `services`,
         so the paid image probe runs once a day, not once a runner. */
      imageProbes: fileImageProbeStore(paths.imageProbes),
      // Written whenever it changes, not only at start — S2. `byollm status`
      // is a different process and this file is the whole of what reaches it.
      onServiceStates: (states) =>
        writeServiceStates(paths.serviceStates, states),
      identity: {
        keys: () => identity.load(Date.now()),
        // What was on disk. The runner replaces it from each heartbeat and
        // the loop below writes changes back — cloud_009 §5.
        sites: new Map(Object.entries(pairing.sites)),
        // And what was ever approved, which is what a re-offered id is
        // compared against — V1-1.
        known: new Map(Object.entries(pairing.known ?? {})),
      },
      daemonVersion: DAEMON_VERSION,
      loaded,
      budgets,
      spend,
      spentGrants,
      ingress,
      /**
       * The memory guard, wired here and nowhere else — B080.
       *
       * Same rule as `spawnServer`: only the daemon that runs jobs gets one,
       * because `connect`, `services` and `status` build runners to ask
       * questions and none of them should be spawning `vm_stat` to do it.
       *
       * This is the line that makes the guard exist. Without it `memoryGate`
       * is a function with tests and no reader — which is the state B080 sat
       * in for two commits, and the state `spawnServer` was still in until
       * B092 wired it directly below.
       */
      readMemory: readHostMemory,
      /**
       * On-demand start, finally connected to something — B092.
       *
       * `ensureLocalServer` has had no production caller since B050 built
       * it: the seam existed, the start command existed, and nothing ever
       * passed this. So a configured-but-stopped server was advertised
       * (B056) and then never started, which is the claimed-then-failed job
       * B087 stopped by refusing to advertise it at all.
       *
       * **The seam being absent by default is right and stays.** `status`,
       * `connect` and `services` each build a Runner to ANSWER something,
       * and none of them may launch a process as a side effect of being
       * asked. What was missing was passing it in the one place that should
       * have it: the long-running daemon, here.
       *
       * Three things had to be true before this was safe, and now are.
       * The memory guard refuses BEFORE the start rather than after, which
       * is the check that was missing on 09-08. B087 makes advertising
       * self-heal, so this one line restores B056's ruling with nothing
       * else to remember. And B079's headline — "byollm now starts a local
       * model server when a job needs one" — becomes true here, which is
       * why the sentence and this line ship in the same release.
       *
       * **Detached and unreferenced, with no stdio.** A model server is not
       * this daemon's child in any sense that matters: it outlives a daemon
       * restart the way it would if its owner had started it, and holding
       * its pipes would mean a full output buffer could block the process
       * that is supposed to be serving jobs. `startCommandFor` supplies a
       * hardcoded argv and nothing from a job reaches it
       * ({@link MUSTS.NO_PAYLOAD_ROUTING}), so there is no shell here and
       * nothing to quote.
       */
      spawnServer: (command) => {
        spawnLocalServer(command, (message) => {
          io.err(`${message}\n`);
        });
      },
      onEvent: (event) => {
        report(origin, event, io);
        /* B360: which site said it decides whether it counts — see
           `offerInbox`. It used to be whichever site spoke last. */
        if (event.type === "update-offered")
          inbox?.receive(origin, event.version);
        // The set follows consent, and the file follows the set — cloud_009
        // §5. Not awaited, for the reason the revocation branch below gives:
        // an event handler that throws takes the runner with it, and a file
        // that cannot be written is worth a message rather than a crash.
        if (event.type === "heartbeat") {
          void recordSites(pairings, origin, runner.sites, {
            known: runner.known,
          })
            .then(async () => {
              // Then read the file back, because a re-pair may have happened
              // in another terminal. `byollm connect` cannot call into a
              // running loop, so it arrives the only way one process can hand
              // something to another here — through the file both share.
              //
              // This used to carry approvals through the same door. There are
              // no approvals any more (Amendment K); the door stays for the
              // one thing pairing still produces.
              await pairings.load();
              const fresh = pairings.get(origin);
              if (fresh?.controlPlanePublic !== undefined) {
                runner.adoptControlPlaneKey(fresh.controlPlanePublic);
              }
            })
            .catch((error: unknown) => {
              io.err(
                `could not record the site list for ${origin}: ` +
                  `${error instanceof Error ? error.message : "unknown error"}\n`,
              );
            });
        }

        // Revocation drops the pairing — cloud_008 §2.3, finding 24.
        //
        // The daemon stopped and said so, and left the pinned site key on
        // disk. So `byollm run` came back tomorrow and tried to reconnect to
        // a site that had withdrawn consent: refused, correctly, but the
        // machine still held a key for a relationship that had ended, and the
        // user's own `byollm list` still showed the pairing.
        //
        // Revocation is the site saying the relationship is over. Making that
        // durable on this side is the daemon's half of
        // `REVOCATION_IMMEDIATE`, and re-connecting is a re-pair — which is a
        // consent screen, which is the point.
        //
        // Not awaited: an event handler that throws would take down a runner
        // that has already stopped, and a pairing file that cannot be written
        // is worth a message rather than a crash.
        /**
         * Mark, never destroy — ruled 2026-09-03.
         *
         * This deleted the pairing from disk. That turned a wrong server
         * answer into local data loss, and the bug that produced this ruling
         * is the proof that the answer can be wrong: an owner-scoped guard
         * refused devices that had never been revoked, and each one deleted
         * its own pairing on the way down. A device paired thirty seconds
         * earlier lost its pins and its owner lost the evidence.
         *
         * Deleting bought no safety. Enforcement lives where the authority
         * is: the hub refuses a revoked device whatever this file remembers,
         * so the local copy protects nothing and its absence explains
         * nothing. `byollm forget` still exists for somebody who means it.
         *
         * The runner has already stopped serving by the time this fires —
         * `#revokedBy` sets `#stopped` and cancels everything — so what is
         * left to do is say so.
         */
        if (event.type === "revoked") {
          io.out(
            `${new URL(origin).host} says this device was revoked. ` +
              `It has stopped serving.\n` +
              `  The pairing is kept, not deleted — re-pair to return:\n` +
              `    byollm connect ${origin}\n`,
          );
        }
      },
    });
    runners.push(runner);
  }

  if (runners.length === 0) {
    // Every origin that got here was skipped for a reason already said out
    // loud above; `nothingToServe` supplies the consequence and decides
    // whether exiting would hand the supervisor a loop.
    return nothingToServe(paths, io, signal, supervised, origins, pollMs);
  }

  // Leases are released on the way out, so the app sees work return to the
  // queue at once instead of waiting for a lease to lapse.
  // Only take over the process's signals when nobody handed us one of their
  // own — an embedder (or a test) that passed a signal owns its own lifecycle.
  if (signal === undefined) {
    const stop = (): void => {
      controller.abort();
      // Ctrl-C must end in an exit, whatever the release path does. Without a
      // rejection handler a failing `shutdown` left `process.exit` unreached
      // and killed the daemon on an unhandled rejection instead — the same
      // exit, with a stack trace and a misleading code.
      Promise.all(runners.map((runner) => runner.shutdown("shutdown"))).then(
        () => {
          process.exit(0);
        },
        (error: unknown) => {
          // Leases will lapse on their own; say what happened and leave a
          // non-zero code so a supervisor can tell this apart from a clean
          // stop.
          io.err(`shutdown did not complete cleanly: ${String(error)}\n`);
          process.exit(1);
        },
      );
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  }

  /**
   * Say it is working, on the surface where nobody else will — B037.
   *
   * `byollm run` printed nothing at all on start. On Windows especially,
   * where it is the path that reliably works, a person ran it and watched an
   * empty terminal: no way to tell "serving" from "hung" from "silently
   * failed", so the honest reaction was to assume the worst and stop.
   *
   * The supervised daemon has always logged its state; this is the same
   * sentence on the foreground path, which is the one somebody is actually
   * looking at. It names the device because that is the word the dashboard
   * uses, and says where the enabling happens, because the next question
   * after "is it running" is always "then why is nothing arriving".
   */
  io.out(
    servingLine(
      await labelFor(paths, undefined),
      describeOrigins(origins),
      keptRunningBy,
    ),
  );

  await ingress.applyRetention(Date.now());

  /**
   * Take an offered update, if this machine was told to — B053.
   *
   * Raced against the runners rather than checked between ticks: `run()` is
   * a long-lived promise and there is no between. The watcher resolves only
   * when an update has been taken, so on every other path this is the same
   * `await` it always was.
   */
  const updated = inbox
    ? watchForUpdate({
        runners,
        io,
        signal: controller.signal,
        offered: inbox.current,
        offeredBy: inbox.origin,
        journal,
        lastUpdate: paths.lastUpdate,
      })
    : new Promise<boolean>(() => undefined);

  const tookUpdate = await Promise.race([
    Promise.all(runners.map((runner) => runner.run(controller.signal))).then(
      () => false,
    ),
    updated,
  ]);
  controller.abort();
  await Promise.all(runners.map((runner) => runner.shutdown("shutdown")));
  if (tookUpdate) {
    /* Exit so the supervisor starts the new binary. This process is the old
       one — it cannot become the new one, and a daemon that installed an
       update and went on running would report a version it is not. */
    journal.say("updated — exiting so the supervisor starts the new version");
    await journal.settled();
  }
  return 0;
}

/**
 * Wait for an offer, then take it — B053.
 *
 * Resolves `true` only when the machine actually moved, so the caller can
 * exit and let the supervisor start the new binary. Every other outcome —
 * refused, rolled back, stranded — leaves the daemon serving and never
 * resolves, because none of them is a reason to stop working.
 *
 * Exported for the reason {@link spawnCommand} is: a private closure inside
 * the loop is a seam nothing can exercise, and the paths worth exercising
 * here are the ones where an update does not happen.
 */
export async function watchForUpdate(input: {
  readonly runners: readonly Runner[];
  readonly io: CliIo;
  readonly signal: AbortSignal;
  readonly offered: () => string | undefined;
  /** Which origin made the offer, for the account's first line — #9594. */
  readonly offeredBy?: () => string | undefined;
  /**
   * Where the update's lines go. The service log alone (`io.err`) unless the
   * caller has the ingress log to hand, which is what `byollm logs` reads.
   */
  readonly journal?: UpdateJournal;
  /** Where a kept update is left for the next daemon to announce. */
  readonly lastUpdate?: string;
  readonly wait?: (ms: number) => Promise<void>;
  readonly run?: CommandRunner;
  readonly drainMs?: number;
  /** The provenance check, stubbed in tests; the registry's otherwise. */
  readonly verify?: (version: string) => Promise<Provenance>;
  /** Where npm and byollm are looked for, pinned in tests; this process's otherwise. */
  readonly host?: Host;
}): Promise<boolean> {
  const wait =
    input.wait ?? ((ms: number) => new Promise<void>((w) => setTimeout(w, ms)));
  /**
   * Versions this process has already attempted.
   *
   * The offer keeps arriving until the machine takes it, so without this a
   * failed update becomes a loop that reinstalls the same broken version
   * every second. With it, a machine that rolled back sits on the version it
   * has and waits for a different answer — which is what a rollback means.
   */
  const tried = new Set<string>();
  const journal =
    input.journal ??
    updateJournal({
      err: (text) => {
        input.io.err(text);
      },
    });
  for (;;) {
    if (input.signal.aborted) return false;
    const version = input.offered();
    if (version !== undefined && !tried.has(version)) {
      tried.add(version);
      const began = Date.now();
      const deps = realUpdateDeps({
        run: input.run ?? spawnCommand,
        ...(input.verify === undefined ? {} : { verify: input.verify }),
        ...(input.host === undefined ? {} : { host: input.host }),
        drain: async () => {
          const tallies = await Promise.all(
            input.runners.map((runner) =>
              runner.drain(input.drainMs ?? UPDATE_DRAIN_MS),
            ),
          );
          /* A runner per paired origin; the machine drained all of them. */
          return {
            finished: tallies.reduce((n, t) => n + t.finished, 0),
            stillRunning: tallies.reduce((n, t) => n + t.stillRunning, 0),
          };
        },
        report: journal.say,
      });
      const lastUpdate = input.lastUpdate;
      const outcome = await update(
        DAEMON_VERSION,
        version,
        {
          ...deps,
          /* Left for the daemon the supervisor starts next, the only one
             that can say "now running" — #9594. Before the re-register, not
             after: that is the step that may not return to this process. A
             failed write costs that one line and nothing else. */
          reregister: async () => {
            if (lastUpdate !== undefined) {
              await rememberUpdate(lastUpdate, {
                from: DAEMON_VERSION,
                to: version,
                at: began,
              }).catch(() => undefined);
            }
            await journal.settled();
            return deps.reregister();
          },
        },
        input.offeredBy?.(),
      );
      await journal.settled();
      if (outcome.kind === "updated") return true;
      /* Nothing moved, or it moved back. Either way this machine is still
         the one it was, so it goes back to work rather than sitting drained
         waiting for a restart nobody is going to perform. */
      for (const runner of input.runners) {
        runner.resumeClaiming();
      }
      /* And it keeps watching. Returning here — which it did — meant a
         machine that failed one update never took another until it was
         restarted, so the fix for a bad release could not reach exactly the
         machines the bad release had landed on. */
    }
    await wait(UPDATE_POLL_MS);
  }
}

/**
 * One line per event.
 *
 * Every interpolated string that could contain remote text goes through
 * {@link stripControlChars} first: a refusal reason or an error message may
 * quote a payload, and text that can repaint a terminal can forge output
 * (byollm_004 §5's ANSI/log-injection row).
 */
function report(origin: string, event: RunnerEvent, io: CliIo): void {
  const at = new Date().toISOString().slice(11, 19);
  const host = new URL(origin).host;

  switch (event.type) {
    case "claimed":
      io.out(`${at} ${host} claimed ${event.kind} ${event.jobId}\n`);
      break;
    case "finished":
      io.out(
        `${at} ${host} ${event.outcome} ${event.jobId} ` +
          `(${String(event.durationMs)}ms)\n`,
      );
      break;
    case "no-free-slot":
      /**
       * The line Todd needed and did not get — B196.
       *
       * Named as "taking no new work" rather than "busy", because busy is what
       * an owner assumes anyway and the point of the line is that the
       * assumption may be wrong: the same state is reached by two jobs running
       * and by two slots lost to the leak `.88` still carries.
       *
       * The remedy is not offered, deliberately. On `.88` it is a restart; on
       * `.89` a leaked slot cannot happen; and telling somebody to restart a
       * device that is legitimately serving two long jobs would be the worse
       * error. What the line owes them is the fact and the numbers.
       */
      io.out(
        `${at} ${host} taking no new work — ${String(event.active)} of ` +
          `${String(event.concurrency)} slots held\n`,
      );
      break;
    case "free-slot-again":
      io.out(
        `${at} ${host} taking work again — ${String(event.free)} slot(s) free\n`,
      );
      break;
    case "refused":
      io.out(
        `${at} ${host} refused ${event.jobId}: ` +
          `${stripControlChars(event.reason)}\n`,
      );
      break;
    case "revoked":
      io.out(`${at} ${host} this runner was revoked. Stopping.\n`);
      break;
    // Not a fault and not a revocation: the terms this machine runs under
    // changed, and the person who has to read them is the one at this
    // keyboard. The daemon keeps running and keeps its pairing.
    case "awaiting-consent":
      // Names the sites, because "something changed" sends somebody hunting.
      // A pairing covers a set now (cloud_009 §5), and one site's terms
      // moving leaves every other site running.
      io.out(
        `${at} ${host} paused for ${event.sites.join(", ")} — the terms ` +
          `changed and are waiting for you. Open your connections page to ` +
          `read them; nothing runs for those sites until you do.\n`,
      );
      break;
    case "site-key-changed":
      // Refused, not applied. The map is keyed by identity key id, so this is
      // an encryption key moving under an identity whose fingerprint somebody
      // already compared — which is the substitution pinning exists to stop.
      io.err(
        `${at} ${host} refused a changed key for site ${event.site}. ` +
          `Nothing was re-pinned. If this site rotated its keys on purpose, ` +
          `re-pair with \`byollm connect\`.\n`,
      );
      break;
    case "site-rotated":
      // Loud, and on stdout rather than stderr: this is not a fault. It is a
      // key movement that verified, which is the one thing that must never
      // happen quietly — C.5. Both fingerprints are printed because the whole
      // point is that somebody can compare the new one against what the site
      // now shows, and the old one against what they remember approving.
      io.out(
        `${at} ${host} site ${event.site} rotated its key.\n` +
          `    was: ${event.fromFingerprint}\n` +
          `    now: ${event.fingerprint}\n` +
          `    Accepted because the previous key signed for this one. ` +
          `Nothing was re-approved by hand.\n` +
          (event.path.length > 2
            ? `    Through ${String(event.path.length - 1)} rotations since ` +
              `the key this device approved.\n`
            : ""),
      );
      break;
    case "service-not-signed-in":
      // Says what to do, because a notice about a credential that names no
      // command is a notice somebody has to go and research.
      io.err(
        `${at} ${host} ${event.service} is not signed in — it has stopped ` +
          `taking work.\n` +
          `    ${event.detail}\n` +
          `    Sign in with that tool, then restart: ` +
          `\`byollm run\` re-checks on start.\n`,
      );
      break;
    case "service-signed-in":
      /* The other half of the sign-in notice. Somebody was sent to a
         terminal; this is the daemon saying it noticed they went. Without it
         the only evidence the remedy worked is work quietly starting to
         flow, which is not evidence anybody can see. */
      io.err(
        `${at} ${host} ${event.service} is signed in again — it is taking ` +
          `work.\n`,
      );
      break;
    case "service-not-answering":
      /* No sign-in and no plan — #11174 line 7 ix and #10860 point 3. The
         account is signed in; this model did not answer, and nothing here
         can tell a retired id from a plan that lacks it from a CLI that is
         too old. So it says what happened and what the device does next. */
      io.err(
        `${at} ${host} ${event.service} (${event.model}) did not answer — ` +
          `it has stopped taking work.\n` +
          `    ${event.detail}\n` +
          `    Checked again every minute; offered again once it answers.\n`,
      );
      break;
    case "service-answering":
      io.err(
        `${at} ${host} ${event.service} answers again — it is taking work.\n`,
      );
      break;
    case "service-out-of-quota":
      /*
       * Names no command, because there is not one — 019 §3.2.
       *
       * Every other notice on this stream ends in something to run. Ending
       * this one that way would be inventing a remedy: the account is fine,
       * the credentials are fine, and the only thing that fixes it is a
       * clock. So it says when, and says the machine handles the rest, which
       * is true — the service is re-advertised on its own.
       */
      io.err(
        `${at} ${host} ${event.service} is out of quota — it has stopped ` +
          `taking work.\n` +
          (event.until === undefined
            ? `    Nothing to fix and nothing to sign in to. It will be ` +
              `offered again once it answers.\n`
            : `    Back around ${new Date(event.until).toLocaleTimeString()}` +
              `. It will be offered again on its own.\n`),
      );
      break;
    case "upstream-predates-kinds":
      /* Guard (b), byollm_021 §R2: said once a session, and only after the
         retry without the newer kinds was accepted — so it is a finding, not
         a guess. Everything else keeps running. */
      io.err(`${at} ${host} ${stripControlChars(event.message)}\n`);
      break;
    case "upstream-predates-paused":
      /* Guard (c), #10825: said once a session, after the retry without
         `paused` was accepted. The service is out of the advertisement
         either way; what is lost is the owner seeing why off this machine. */
      io.err(
        `${at} ${host} ${stripControlChars(event.upstream)} predates the ` +
          `paused-services report, so it is not told that ` +
          `${event.services.map((s) => `\`${stripControlChars(s)}\``).join(", ")} ` +
          `${event.services.length === 1 ? "is" : "are"} out of quota. ` +
          `Everything else keeps running; \`byollm status\` still says it ` +
          `here.\n`,
      );
      break;
    case "now-serving":
      /**
       * The mitigation for site policy moving to the account — Amendment K.
       *
       * This line used to ask a question ("run `byollm approve`"); it now
       * reports a fact, and that difference is the trade. A device owner no
       * longer decides which sites this machine serves. What they keep is
       * knowing, at the machine, the first time each one asks for anything —
       * and the levers that bound it, which the message names because a
       * notice with nothing to do about it is just noise.
       */
      io.out(
        `${at} ${host} now serving ${event.site}` +
          /* byollm_012 §6: the first-job line for a site gains this. */
          `${event.withTools === true ? " with its tools" : ""}, enabled from your ` +
          `dashboard.\n    fingerprint: ${event.fingerprint}\n` +
          `    Not expected? \`byollm stop\` stops all work, and ` +
          `\`byollm forget\` drops the pairing.\n`,
      );
      break;
    case "site-refused":
      io.err(
        `${at} ${host} refused site ${event.site}: ` +
          `${stripControlChars(event.reason)}. Nothing was pinned.\n`,
      );
      break;
    case "serving-nothing":
      // Said once, and said as the ordinary thing it is. This used to print
      // "this runner was revoked" and delete the pairing — a sentence that
      // was true only when it happened to be, and destructive when it was
      // not.
      io.out(
        `${at} ${host} nothing is consented for this device right now. ` +
          `The pairing stands; work resumes when a site is connected again.\n`,
      );
      break;
    case "consent-resumed":
      io.out(`${at} ${host} resumed — thank you.\n`);
      break;
    case "error":
      io.err(`${at} ${host} ${stripControlChars(event.message)}\n`);
      break;
    case "heartbeat":
      break;
  }
}

// -- status ------------------------------------------------------------------

/**
 * What `byollm status` says about the memory guard.
 *
 * Separate from the command so it can be tested against readings nobody can
 * arrange on a laptop — a machine with 1 GB free, a platform with no reader.
 * The command reads the host; this decides what that means.
 */
export function memoryGuardLines(input: {
  memory: MemoryReading;
  pressure: MemoryPressure;
  /**
   * The owner's floor, not the default — B090.
   *
   * This printed {@link DEFAULT_FLOOR_BYTES} unconditionally, which was
   * right for exactly as long as the floor was not configurable. An owner
   * who raises it to 8 GB and then reads "refused below 2.0 GB" is being
   * told their setting did not take, on the one screen that exists to say
   * what this device is doing.
   */
  floorBytes: number;
}): string {
  const gb = gigabytes;
  if (input.memory.kind !== "read") {
    return (
      `memory guard: NOT ACTIVE\n` +
      `  ${input.memory.why}, so jobs are admitted without checking whether\n` +
      `  this machine has room to load a model. Nothing here is refusing on\n` +
      `  memory — which is not the same as nothing needing to be refused.\n`
    );
  }
  const floor = gb(input.floorBytes);
  return (
    `memory guard: active\n` +
    `  ${gb(input.memory.availableBytes)} available of ` +
    `${gb(input.memory.totalBytes)}, pressure ${input.pressure}\n` +
    `  a job that loads a model is refused below ${floor} available, or at\n` +
    `  critical pressure.\n`
  );
}

/**
 * How stale the beat may be before `status` calls the daemon dead — B201,
 * reworked under B202.
 *
 * A live daemon rewrites it every heartbeat, and `DEFAULT_HEARTBEAT_MS` is ten
 * seconds. **Six missed writes**, which is past any single slow tick — a box
 * throttled to its 50m request spends ~2 s on probes alone (B198) — and still
 * inside the dashboard's own 90 s "online" window, so the machine's own
 * `status` is not the last surface to notice its daemon is gone.
 *
 * Erring long on purpose: a false NOT RUNNING sends somebody to restart a
 * working device, and this headline is exactly the one that has to be believed.
 */
const HEARTBEAT_STALE_AFTER_MS = 60_000;

/**
 * Which sentence this beat has earned — B228.
 *
 * Asked again here rather than carried down from the decision above, because
 * the two call sites want different things: the decision wants "is it stale at
 * all", and the message wants "which fact am I explaining".
 *
 * **My first version suppressed this whenever the beat was also old**, on the
 * theory that the age was the better thing to tell somebody. A mutation went
 * straight through it, and the reason is that the theory was wrong: a beat
 * twenty minutes old whose process is GONE and one whose process is still
 * there are different situations — stopped versus wedged — and only one of
 * them is fixed by restarting. Suppressing the specific fact because a vaguer
 * one was also true is the wrong way round.
 */
const beatIsGone = (beat: DaemonHeartbeat): boolean => beatWriterIsGone(beat);

/** An age in the plainest words — the shape `describeDrift` uses for a skew. */
function describeAge(ms: number): string {
  const seconds = Math.round(Math.abs(ms) / 1000);
  return seconds < 120
    ? `${String(seconds)} seconds`
    : `${String(Math.round(seconds / 60))} minutes`;
}

/**
 * What `status` has to read to say whether this device is running.
 *
 * Read once, here, for both of its forms — the prose headline and
 * `--json`'s `state` — so the two cannot come to different answers about the
 * same machine. A tray that reads one and a person who reads the other are
 * looking at the same device.
 */
async function readRunState(
  paths: DaemonPaths,
  service: ServiceIo,
  pairings: Pairings,
  now: number,
) {
  // **A persistent rejection is a state, and it leads.**
  //
  // This line said `running` for hours while every heartbeat the daemon sent
  // was refused. True, and useless: the daemon was running, reporting
  // nothing, invisible to the hub, and the device's page showed frozen data.
  // The only surface that knew was a log line nobody tails.
  //
  // So the headline answers "is this device working" rather than "is the
  // process alive", and those turned out to be different questions.
  const health = await readHealth(paths.health);

  /**
   * A daemon that has stopped beating has stopped running — B201, reworked
   * under B202.
   *
   * **The first version of this read `health.json`'s `at` as a per-beat stamp.
   * It is not**, and the line three above its call site says so: health is
   * *"written on the transition rather than every beat, so a healthy daemon is
   * not rewriting a file every ten seconds to say nothing changed."*
   *
   * That was wrong in both directions at once — an absent file left a dead
   * daemon reading `running`, and a daemon that failed once and recovered
   * froze `at` at the recovery and read `NOT RUNNING` a minute later while
   * serving perfectly. I read `#recordHealth`'s body and never its callers.
   *
   * `heartbeat.json` is written every beat and overwritten in place, so its
   * age means exactly what this arm needs it to mean.
   *
   * `#recordHealth` stamps `at` on **every heartbeat**, so a live daemon
   * refreshes this file every ten seconds. A dead one freezes `at` — and
   * leaves `consecutiveFailures` at whatever it was, which after a healthy run
   * is **zero**. So `failing` never trips, `supervision.state` on a box is
   * `absent` because there is no systemd to ask, and the headline fell all the
   * way through to **`running`** for a process that did not exist.
   *
   * That happened. On 09-15 box-1's daemon was gone — a `/proc` walk found
   * only the console — while `status` reported a working device, and the only
   * truthful instrument anybody had was typing the walk by hand.
   *
   * **The honest signal was already on disk and this surface never asked** —
   * the same shape as the provenance model B197 found, two rows apart.
   */
  const beat = await readHeartbeat(paths.heartbeat);
  /**
   * Absent counts, and only for a device that is meant to be serving.
   *
   * box-1's shape: the container restarted, the PVC carried `~/.byollm`
   * across, and the daemon was gone — so its beat file is there and stale. A
   * daemon that has never run since this version wrote none at all, and for a
   * PAIRED device that is still "not running"; for a machine nobody has set
   * up it is just that, which the screen says better further down.
   */
  const serving = pairings.list().length > 0;
  /**
   * Two ways to know, and the second closes a full minute of lying — B228.
   *
   * The age arm alone leaves a window the width of the staleness threshold: a
   * daemon killed five seconds ago has a fresh file, `consecutiveFailures` is
   * zero because it was working when it died, `supervision.state` is `absent`
   * for a daemon run in a terminal, and the headline falls through to
   * `running` for a process that does not exist. **That is exactly the minute
   * in which somebody who just typed `byollm stop` types `byollm status`** —
   * which is what Todd did on 09-16, on `.89`, before the beat file existed
   * at all.
   *
   * The pid has been on the record since B202 with a comment saying what it
   * is for, and nothing asked it for three releases. Asking it can only
   * demote: `ESRCH` is proof of death, a successful signal proves nothing
   * because pids are reused. See {@link beatWriterIsGone}.
   */
  const aged = beat !== undefined && now - beat.at > HEARTBEAT_STALE_AFTER_MS;
  const stale = beat === undefined ? serving : aged || beatWriterIsGone(beat);

  /**
   * The supervisor's answer, asked once and used twice — ruled 2026-09-03.
   *
   * `state:` printed `running` two lines above `service: installed but NOT
   * running`. One display holding two truths, and a status that disagrees
   * with itself teaches the reader to trust neither line.
   *
   * The cause was that this headline consulted a local flag and the health
   * file and never the supervisor, so it was answering a narrower question
   * than the word `state` promises. It is meant to answer "is this device
   * working", and a device whose service is dead is not working.
   *
   * `PAUSED` is gone from this list (B043) because it was the worst version
   * of that same bug: it outranked every other state and was set by a flag
   * the daemon did not read, so the one line people check said the machine
   * was idle while it claimed work.
   *
   * `absent` does not demote it: no service registered is the ordinary shape
   * of `byollm run` in a terminal, which is working fine.
   *
   * **A machine nobody has set up is not running either.** No config, no
   * heartbeat: nothing has ever run here, and this line said `running` — the
   * headline for "working" on a device with nothing to work with, above a
   * service list showing the built-in default as if somebody had chosen it.
   * Zero and unknown never look alike (`docs/standards.md`), and "never set
   * up" is a zero this screen can know. A beat outranks it: `byollm run` on
   * the defaults is a daemon that is running, whatever the file says.
   */
  const plan = servicePlan(serviceTarget(paths, service));
  /* Under a supervisor there is no service manager to ask — on a box,
     `systemctl` is not even installed — and asking would only produce the
     `absent` that printed "not installed". */
  const keeper = await readKeptRunningBy(paths.supervisor);
  const supervision: ServiceState =
    keeper === undefined
      ? await serviceState(plan, service.run)
      : { state: "absent" };
  const revoked = await revokedMark(paths.health);
  return { health, beat, stale, plan, keeper, supervision, revoked };
}

/**
 * The number on `byollm status --json`'s shape — cloud_016 §6.
 *
 * A tray built against one release reads a daemon that has updated itself
 * since, so the shape outlives the code that wrote it. Fields are only ever
 * ADDED, and a reader ignores fields it does not know; adding one leaves
 * this at 1. It moves only when an existing field is removed, renamed, or
 * changes what its values mean — including a fourth word for `state` — and
 * a reader that sees a number it was not built for knows not to guess.
 *
 * `status-json.test.ts` pins every field of 1 by name and type, so the
 * change that breaks a tray cannot land without this line changing too.
 */
export const STATUS_FORMAT = 1;

/**
 * The README's three states, as the words a program reads.
 *
 * - `running`: installed to run, and running.
 * - `stopped`: nothing is installed to start it — the person stopped it, or
 *   never started it.
 * - `needs_attention`: installed to run, and not running.
 *
 * "Not running" is the prose headline's sense of it, from the same reads: a
 * dead or wedged daemon, a supervisor that says it is down, a hub refusing
 * every message, a revoked credential. Each of those is a device that is
 * meant to serve and is not, which is what the tray has to show.
 */
export type StatusState = "running" | "stopped" | "needs_attention";

/** `byollm status --json`'s object, format 1. */
export interface StatusJson {
  readonly format: typeof STATUS_FORMAT;
  readonly state: StatusState;
  /** The daemon's own version, as `byollm --version` prints it. */
  readonly daemonVersion: string;
  /** The services this device runs, by the names the owner gave them. */
  readonly services: readonly string[];
  readonly autoUpdate: boolean;
  /** Paired with at least one app. Which ones, and as whom, is not said. */
  readonly paired: boolean;
  /**
   * The daemon runs on the Node the BYOLLM app installed, and that Node is
   * older than this release calls safe — #11052, ruled on #10660. False in
   * every other case, and always on a person's own Node. Added to format 1;
   * a tray from before it reads its absence as false.
   */
  readonly appNodeOutdated: boolean;
  /**
   * The models plain `status` names as addable, each with its provider —
   * #12052, ruled on #11094 part 4 B and #11174 line (c). Claude's are
   * families (`sonnet`), OpenAI's are Codex's slugs; none was refused or
   * declined on this device, and below Codex's floor no OpenAI one is
   * listed. Empty when there is nothing to add. Added to format 1; a tray
   * from before it reads its absence as an empty list.
   */
  readonly addableModels: readonly AddableModel[];
}

/**
 * What can be added, from the config, the note beside it and Codex's cache
 * file — #12052. Runs nothing: `codex.cached()` is a file read, and only
 * when a Codex service is configured.
 */
async function addable(
  paths: DaemonPaths,
  configured: boolean,
  services: Record<string, ServiceBlock>,
  codex: CodexSource,
): Promise<ReturnType<typeof whatCanBeAdded> | undefined> {
  if (!configured) return undefined;
  const hasCodex = Object.values(services).some(
    (block) => block["type"] === "codex-cli",
  );
  return whatCanBeAdded(
    services,
    await readRefusals(paths.config),
    hasCodex ? await codex.cached() : undefined,
  );
}

/**
 * `byollm status --json` — one object on stdout, and nothing else there.
 *
 * For the tray (cloud_016 §6), which runs this rather than opening a port.
 * It carries no secret, no key and no account: a service is named as the
 * owner named it, never with who is signed in to it, and "paired" is a
 * yes or no rather than the apps and the owners they paired as.
 *
 * Read-only, where plain `status` is not quite: plain `status` retires an
 * old allowlist file and says so, which is a person's notice and a change
 * on disk. A tray polling every few seconds should do neither, so the
 * retirement is left to `status` and `run`, and a skipped pairing goes to
 * stderr where it cannot break the JSON.
 */
async function commandStatusJson(
  paths: DaemonPaths,
  io: CliIo,
  service: ServiceIo,
  codex: CodexSource,
): Promise<ExitCode> {
  const loaded = await loadConfig(paths.config);
  const configured = await exists(paths.config);
  const pairings = new Pairings(paths.pairings);
  await pairings.load();
  reportSkipped(pairings, { ...io, out: io.err });

  const { health, beat, stale, plan, keeper, supervision, revoked } =
    await readRunState(paths, service, pairings, Date.now());
  const failing =
    health !== undefined && health.consecutiveFailures >= FAILURES_BEFORE_ALARM;
  /* "Installed to run" is anything that will start it without a person: a
     supervisor that knows the unit, a box's own supervisor, or Windows's
     Startup-folder fallback, which the supervisor cannot see. */
  const fallback = plan.fallback;
  const installed =
    keeper !== undefined ||
    supervision.state !== "absent" ||
    (fallback !== undefined && (await exists(fallback.unitPath)));
  const state: StatusState = !installed
    ? "stopped"
    : supervision.state === "installed" ||
        stale ||
        failing ||
        revoked !== undefined
      ? "needs_attention"
      : "running";

  const status: StatusJson = {
    format: STATUS_FORMAT,
    state,
    daemonVersion: DAEMON_VERSION,
    services: configured ? Object.keys(loaded.config.services) : [],
    autoUpdate: loaded.config.autoUpdate,
    paired: pairings.list().length > 0,
    appNodeOutdated:
      (await oldAppNode({
        notePath: paths.appNote,
        platform: service.platform,
        beat,
      })) !== undefined,
    addableModels:
      (await addable(paths, configured, loaded.config.services, codex))?.all ??
      [],
  };
  io.out(`${JSON.stringify(status)}\n`);
  return 0;
}

async function commandStatus(
  paths: DaemonPaths,
  io: CliIo,
  service: ServiceIo,
  codex: CodexSource,
): Promise<ExitCode> {
  const { loaded, configured, ingress, budgets, spend, spentGrants } =
    await context(paths);
  const pairings = new Pairings(paths.pairings);
  await pairings.load();
  reportSkipped(pairings, io);
  await retireAllowlist(paths, io);

  // Whether anything here could admit a stranger at all. A `team` offer on a
  // device paired with nothing serves one person, and both surfaces say so
  // rather than printing the request.
  const hasRelay = pairings
    .list()
    .some((pairing) => pairing.controlPlanePublic !== undefined);

  const now = Date.now();

  io.out(formatVersion());
  // This machine's fingerprint, so an owner can compare it against what a
  // site shows them (byollm_009 §3). A fingerprint nobody can find is a
  // fingerprint nobody compares.
  io.out(
    `identity: ${await new DeviceIdentity(paths.keys).fingerprint(now)}\n`,
  );
  const { health, beat, stale, plan, keeper, supervision, revoked } =
    await readRunState(paths, service, pairings, now);
  const failing =
    health !== undefined && health.consecutiveFailures >= FAILURES_BEFORE_ALARM;
  const notSetUp = !configured && beat === undefined;
  /* Stopped by the daemon itself because the BYOLLM app was removed — #11051.
     Believed only while it is still true: no service registered and no
     daemon beating. A `byollm start` or a running daemon since outranks it. */
  const mark = await readAppRemoved(paths.appRemoved);
  const appRemoved =
    mark !== undefined &&
    keeper === undefined &&
    supervision.state === "absent" &&
    (beat === undefined || stale)
      ? mark
      : undefined;

  io.out(
    `state: ${
      appRemoved !== undefined
        ? "STOPPED — the BYOLLM app was removed"
        : revoked !== undefined
          ? "REVOKED"
          : supervision.state === "installed" || stale
            ? "NOT RUNNING"
            : failing
              ? "NOT REPORTING"
              : notSetUp
                ? "NOT SET UP"
                : "running"
    }\n`,
  );
  if (appRemoved !== undefined) {
    io.out(
      `  the BYOLLM app is no longer at ${appRemoved.app}, so on ` +
        `${new Date(appRemoved.at).toISOString().replace(/\.\d{3}Z$/u, "Z")} ` +
        `this device's daemon removed its start-at-login entry and stopped.\n` +
        `  Your config, keys and pairings are untouched in ${paths.root}.\n` +
        `  To serve again: install the BYOLLM app and open it, or run \`byollm start\`.\n`,
    );
  }
  if (
    appRemoved === undefined &&
    revoked === undefined &&
    !stale &&
    !failing &&
    notSetUp
  ) {
    io.out(
      `  no config at ${paths.config}, and nothing has run here yet.\n` +
        `  ${NOT_SET_UP_HINT}`,
    );
  }
  if (appRemoved === undefined && revoked !== undefined) {
    /* The ruled sentence, as the headline's own explanation. Everything below
       it on this screen describes a device that is not going to serve
       anything until it is paired again. */
    io.out(
      `  ${REVOKED_SENTENCE}.\n` +
        `  ${revoked.origin} no longer accepts this device's credential.\n` +
        revokedRemedy(
          revoked.origin,
          keeper !== undefined || supervision.state !== "absent",
        ),
    );
  }
  if (appRemoved === undefined && stale) {
    /**
     * Said with the evidence, because "NOT RUNNING" from a surface that was
     * wrong about exactly this an hour ago has to show its working — and the
     * three ways of being not-running have DIFFERENT working.
     *
     * Printing the age when the argument was the missing process would show a
     * reader a number that does not support the verdict, on the one screen
     * that has to be believed. And the never-beat case used to print the age
     * too: `now - (beat?.at ?? now)` is zero when there is no beat, so a
     * paired machine whose daemon has never run was told "nothing has written
     * this device's heartbeat for 0 seconds", which is not a sentence about
     * anything.
     */
    const why =
      beat === undefined
        ? `  nothing has ever written this device's heartbeat, and this ` +
          `device is paired — so a daemon was meant to be running here and ` +
          `has not.\n`
        : beatIsGone(beat)
          ? /* No "only": this arm is reached for an old beat too, and "only
               20 minutes old" would be the sentence being wrong out loud. */
            `  the process that wrote this device's heartbeat (pid ` +
            `${String(beat.pid)}) is gone, and the beat is ` +
            `${describeAge(now - beat.at)} old — it was stopped rather than ` +
            `wedged.\n`
          : `  nothing has written this device's heartbeat for ` +
            `${describeAge(now - beat.at)} — a running daemon rewrites it ` +
            `every heartbeat, so it is not running.\n`;
    io.out(
      why +
        `  anything below is the last thing it believed, not what is true ` +
        `now.\n`,
    );
  }
  if (failing) {
    io.out(
      `  the hub has rejected this device's last ` +
        `${String(health.consecutiveFailures)} messages — it is running and ` +
        `invisible.\n` +
        (health.origin === undefined ? "" : `  upstream: ${health.origin}\n`) +
        (health.lastError === undefined
          ? ""
          : `  it said: ${health.lastError}\n`) +
        `  anything below is what this device believes, not what the hub has ` +
        `been told.\n`,
    );
  }
  io.out(
    appRemoved !== undefined
      ? `service: not installed — the daemon removed its own start-at-login ` +
          `entry when the BYOLLM app was removed\n`
      : keeper === undefined
        ? await supervisionLine(plan, supervision, revoked !== undefined)
        : `service: kept running by ${keeper.by}\n`,
  );
  /* The app's own Node, when it is older than this release calls safe —
     #11052. One line in that case and nothing in any other. */
  const oldNode = await oldAppNode({
    notePath: paths.appNote,
    platform: service.platform,
    beat,
  });
  if (oldNode !== undefined) io.out(oldAppNodeLine(oldNode.version));
  io.out("\n");

  /**
   * The memory guard, and whether it is actually guarding — B080.
   *
   * byollm_022 requires this line for the unknown case specifically: if the
   * reader cannot answer, the gate admits normally, and **an absent guard
   * that stays quiet is indistinguishable from one that is passing
   * everything.** That is `stopReasons`' `unavailable` one layer down — we
   * looked, there was nothing to read, and the honest move is to say so.
   *
   * Read directly here rather than through a Runner. The rule that `status`
   * must not spawn is about starting a model server as a side effect of
   * asking a question; this IS the question, asked once, on the screen whose
   * job is to answer it.
   */
  io.out(
    memoryGuardLines({
      ...(await readHostMemory()),
      floorBytes: loaded.config.minAvailableMemoryBytes,
    }),
  );
  io.out("\n");

  io.out("paired apps\n");
  const list = pairings.list();
  if (list.length === 0) {
    io.out("  (none — run `byollm connect <url>`)\n");
  }
  for (const pairing of list) {
    io.out(`  ${pairing.origin}  as ${pairing.ownerLabel ?? pairing.owner}\n`);
    // The pinned key, so an owner can check it against what the app shows.
    // A pin nobody can see is a pin nobody can verify.
    // Every pinned key, so an owner can check each against what the site
    // shows. A pin nobody can see is a pin nobody can verify, and a pairing
    // covering several sites hides several of them behind one line.
    for (const site of Object.values(pairing.sites)) {
      io.out(`    pinned: ${fingerprint(site.identity)}\n`);
    }
  }

  // **Services and defaults. No routes section** — ruled 2026-08-25.
  //
  // `routes` was the old shape's ghost. It listed one line per resolved kind,
  // which in Phase A *was* the service list, and by Phase B it was a third
  // section describing facts the first two already carry: a route is a
  // (service, kind) pair plus which one is the default, and both of those are
  // here. Three displays of two facts is how they drift apart, which is this
  // morning's lesson pointed at our own output.
  //
  // The two facts a service can have about a kind are said apart. Every
  // declared service **answers** the kinds it declares — a mapping may point
  // at any of them — and one of them may additionally be the owner's own
  // **default**, which decides only where a job nothing resolved goes.
  //
  // "selectable for" lived here until Amendment L, meaning "a site may name
  // this one". No site names anything now, so the word described a power
  // nobody has; the kinds a service answers is the fact that survived.
  //
  // There is no separate `defaults` section, and there was one for about an
  // hour. It listed `llm.chat → claude` beside a service line already reading
  // `claude — default for llm.chat`: the same fact twice, which is the
  // criticism that removed `routes` the same afternoon. A display that
  // restates itself is two things to keep in step, and only one of them gets
  // updated.
  const byService = new Map<
    string,
    { answers: string[]; defaults: string[] }
  >();
  for (const route of loaded.routes) {
    const entry = byService.get(route.service) ?? {
      answers: [],
      defaults: [],
    };
    entry.answers.push(route.kind);
    if (route.isDefault) entry.defaults.push(route.kind);
    byService.set(route.service, entry);
  }

  io.out("\nservices\n");
  // What the last probe recorded, if anything has probed. Read rather than
  // re-run — see the comment beside `authLine` below.
  const recorded = await readServiceStates(paths.serviceStates);
  const deviceName = await labelFor(paths, undefined);
  // Nothing written is not the default: the default is what the daemon falls
  // back to, and listing it here told a fresh install it had an Ollama.
  const declared = configured ? Object.entries(loaded.config.services) : [];
  if (!configured) {
    io.out("  (none — run `byollm setup`)\n");
  } else if (declared.length === 0) {
    io.out("  (none configured)\n");
  }
  for (const [name, service] of declared) {
    const entry = byService.get(name) ?? { answers: [], defaults: [] };
    const route = loaded.routes.find((r) => r.service === name);
    const shown =
      route === undefined
        ? service.model
        : `${route.model}  (${route.backendId})`;
    // "private (only you)" rather than "offered to private" — the config's
    // word, with the consequence beside it, so nobody has to already know
    // what the word means to read the line.
    //
    // **The effective scope, not the configured one.** This read
    // `service.offer` and so answered from the file rather than from the
    // daemon: a metered service configured `team` but narrowed to `private`
    // pending spend consent printed "team (you and people you allow)" while
    // refusing every one of them. The config is a request; `route.offerScope`
    // is what happened to it.
    const summary = offerSummary({
      effective: route?.offerScope ?? service.offer,
      configured: service.offer,
      hasRelay,
    });
    const scope =
      `${summary.scope} (${summary.audience})` +
      (summary.narrowedBy === undefined ? "" : ` — ${summary.narrowedBy}`);

    /**
     * What the last probe found, if anything has probed.
     *
     * Read rather than re-run: this is a different process, and the canary is
     * a real model call — on a metered backend, real money, on a command
     * people run repeatedly while something is wrong.
     *
     * Absent is not signed-out. A machine that has never probed prints what it
     * always printed, because "nothing has asked yet" is not a finding.
     */
    const authLine = authNote({
      service: name,
      device: deviceName,
      report: recorded.get(name),
    });
    // Three short lines rather than one long one. `openai-http:` prefixed
    // onto `mlx-community/Qwen2.5-14B-Instruct-4bit` with a scope after it
    // wrapped at any sane terminal width, and a wrapped line in a column
    // layout stops looking like a column at all.
    //
    // The backend id goes with the scope rather than the model: it is the
    // same *kind* of fact — how this service behaves — while the model is the
    // thing a person recognises and the only part that is genuinely long.
    io.out(`  ${name}\n`);
    io.out(`      ${shown}\n`);
    const says: string[] = [];
    if (entry.answers.length > 0) {
      says.push(`answers ${entry.answers.join(", ")}`);
    }
    if (entry.defaults.length > 0) {
      // Named as *yours*, because that is the whole of what a default is now:
      // where your own work goes when nothing resolved it. A relayed job
      // arrives already resolved and never consults it.
      says.push(`your default for ${entry.defaults.join(", ")}`);
    }
    io.out(
      `      ${scope} · ${says.length === 0 ? "not offered — see the problems below" : says.join(" · ")}\n`,
    );
    /* The auth line, when the probe found something to say. Same template as
       `byollm connect` and the daemon's output, so one machine cannot
       describe itself differently depending on where you look. */
    if (authLine !== undefined) {
      io.out(`      ${authLine.line}\n`);
      if (authLine.detail !== undefined) {
        io.out(`        ${authLine.detail}\n`);
      }
    }
  }

  // **Withheld is shown, never merely absent.**
  //
  // A kind two services answer is not advertised until the owner says which
  // wins — correct, and silent in every surface that only lists what *is*
  // advertised. An owner adds a second `llm.generate`, their team's jobs stop
  // matching, and nothing anywhere says why. So it is listed here, by name,
  // with the fix.
  for (const held of loaded.withheld) {
    io.out(
      `  … ${held.kind.padEnd(14)} no default — ${String(held.services.length)} services ` +
        `answer it (${held.services.join(", ")})\n` +
        `      a job naming one of them runs; a job naming none has nowhere ` +
        `to go\n` +
        `      set defaults.${held.kind} in ~/.byollm/config.json\n`,
    );
  }
  for (const problem of loaded.problems) {
    io.out(`  ! ${problem.where}: ${problem.message}\n`);
  }

  /**
   * Claude's models this device could add — #11094 part 4 B, #11174 line (c).
   *
   * Named, with the command, and only named: nothing is added until the
   * person runs it. A model the command already checked and got no answer
   * for is left out (`refused-models.json`, beside the config), so this does
   * not keep offering what was just refused.
   */
  const adds = await addable(paths, configured, loaded.config.services, codex);
  if (adds !== undefined && adds.claude.length > 0) {
    io.out(
      `  + Claude's ${adds.claude.join(", ")} can be added as services of your own\n` +
        "      byollm services add-models    asks before it checks anything\n",
    );
  }
  /* OpenAI's, from Codex's cache file only — #12051, #12052. Status runs no
     Codex subcommand and makes no call; with no cache file it names none,
     and the command is where the installed version and the fallback list
     are read. */
  if (adds?.codexBelowFloor !== undefined) {
    io.out(
      `  + OpenAI's models in Codex's list need Codex ${CODEX_FLOOR} or later; ` +
        `Codex ${adds.codexBelowFloor.join(".")} wrote it\n` +
        "      npm i -g @openai/codex    then byollm services add-models\n",
    );
  } else if (adds !== undefined && adds.openai.length > 0) {
    io.out(
      `  + ${String(adds.openai.length)} of OpenAI's models in Codex's list can be added as services of your own:\n` +
        `      ${adds.openai.map((m) => m.slug).join(", ")}\n` +
        "      byollm services add-models    asks before it checks anything\n",
    );
  }

  /**
   * Who can use this device — and the honest admission that this device does
   * not know.
   *
   * It used to print a list, because it held one: first a per-person
   * allowlist, then a signed roster. Amendment J removed both. Membership now
   * arrives one grant at a time, at claim, so there is no moment at which
   * this device is told the set — and a status surface declares whose
   * knowledge it shows.
   *
   * Saying so is the point rather than an apology. A screen that quietly
   * stopped listing people would read as "nobody", which is the flattering
   * lie in the sentence about who may use somebody's computer.
   */
  io.out("\nwho can use this device\n");
  io.out("  you, always\n");
  const paired = pairings.list();
  if (paired.length === 0) {
    io.out("  nobody else — this device is not paired with anything\n");
  }
  for (const pairing of paired) {
    if (pairing.controlPlanePublic === undefined) {
      // Direct mode, and the reason is worth one line: there is no control
      // plane here, so nothing could ever sign a statement that a stranger
      // may use this machine. Owner-only is not a setting somebody forgot to
      // change (ruled 2026-08-26).
      io.out(
        `  nobody else, through ${pairing.origin} — it has no control plane, ` +
          `so nothing\n   can tell this device who anybody else is\n`,
      );
      continue;
    }
    io.out(
      `  whoever ${pairing.origin} admits, one job at a time\n` +
        `   (this device is not told the list — it checks a signature per ` +
        `job.\n    Manage who is on it from your team page.)\n`,
    );
  }

  /*
   * A ledger that could not be read, named — byollm_016, 2026-09-03.
   *
   * The brakes below go on by themselves when the bookkeeping is
   * unreadable, and a brake nobody can explain is indistinguishable from a
   * broken daemon: the machine simply stops taking community work and every
   * number on this screen says it should be taking it. The file is named,
   * never quoted — it is a record of what this machine did for other people,
   * and that does not belong in a screenshot or a support thread.
   */
  const grantsBlocked = spentGrants.blockedReason(now);
  const untrusted = [
    ["community work", budgets.untrustedReason()],
    ["metered spend", spend.untrustedReason()],
    ["used grants", grantsBlocked],
  ].filter((row): row is [string, string] => row[1] !== undefined);
  if (untrusted.length > 0) {
    io.out("\nbookkeeping this device cannot read\n");
    for (const [what, why] of untrusted) {
      io.out(`  ${what}: ${why}\n`);
    }
    /*
     * Two different brakes, two different sentences — CW's rolling review.
     *
     * The first draft said "your own work is unaffected" for whatever was
     * unreadable, which is true of the two ledgers that count what this
     * machine did for other people and false of the third. The used-grants
     * record guards the wire: while it is unreadable this device refuses
     * every relayed job, the owner's own site work included, because a
     * duplicate of your own metered job is still your money.
     *
     * Saying the reassuring one over the strict one would have somebody
     * reading "your own work is unaffected" on the exact screen explaining
     * why their own work had stopped.
     */
    if (grantsBlocked === undefined) {
      io.out(
        "  it is refusing work for other people until this is fixed. Your " +
          "own work is unaffected.\n",
      );
    } else {
      io.out(
        "  it is refusing every job that arrives through a site, including " +
          "your own, until this is fixed.\n" +
          "  that lasts about two minutes from the last start — long enough " +
          "that nothing it forgot could still be replayed.\n",
      );
    }
    io.out("  move the named file aside and this clears on the next start.\n");
  }

  const spentToday = spend.summary(now);
  /**
   * One row per SERVICE, and it used to be one per route — B113, found by
   * running it.
   *
   * `loaded.routes` carries a row for every (service, kind) pair, so a
   * service answering both `llm.generate` and `llm.chat` printed its ceiling
   * twice, identically, in a block whose subject is services and whose
   * numbers are per service. `spend.summary` is keyed by service too, so the
   * second line was the same money counted again on screen.
   *
   * **It was latent until this hour.** Two kinds on one service was rare
   * enough to miss while people hand-wrote configs; `byollm services manage`
   * writes both kinds on every service it creates, which makes the doubling
   * the normal case from today. The queued row and the live text it
   * falsifies, meeting — instruction 7's converse, arriving from the other
   * direction.
   */
  const metered = [
    ...new Map(
      loaded.routes
        .filter((r) => r.cost === "metered")
        .map((route) => [route.service, route]),
    ).values(),
  ];
  if (metered.length > 0) {
    /**
     * Whose spending this bounds, said in the heading — B113.
     *
     * It read *"metered services — your money"* over
     * *"glm-5.2: $0.00 spent today of $25.00"*, **and Todd read that as a
     * personal budget.** That is the evidence: it is a ceiling on OTHER
     * PEOPLE'S work, and his own jobs neither count toward it nor stop at it.
     *
     * The code is explicit in both directions and this line contradicted
     * both. `runner.ts` records a charge only when the job is `community` —
     * *"Own work is not counted: their machine, their key, their call"* — and
     * `spend.ts` says of the ceiling *"Only community metered work consults
     * this — the owner's own jobs never reach it, so a bookkeeping failure
     * cannot brake the machine's own work."*
     *
     * "Your money" was not wrong about who pays. It was wrong about who
     * spends, on a screen whose whole job is to say what this machine is
     * doing for other people.
     */
    io.out("\nmetered services — your account, spent by other people\n");
    for (const route of metered) {
      const spent = spentToday[route.service] ?? 0;
      /**
       * Bounded is `offerScope`, not `spendAcknowledged` — found writing the
       * line above.
       *
       * The two travel together for a widened service, which is why this
       * survived: `resolveConfig` refuses a shared metered service that has
       * an acknowledgement without a ceiling. They come apart for a service
       * that acknowledged and stayed **private** — which printed
       * *"$0.00 spent today of $0.00"*, a zero cap on a service nobody else
       * can reach, i.e. two false claims in one line.
       *
       * The ceiling is consulted for community work on a widened service and
       * nothing else, so that is the condition this reports.
       */
      const bounded =
        route.offerScope !== "private" &&
        route.spendDailyCapCents !== undefined;
      io.out(
        bounded
          ? `  ${route.service}: ${dollars(spent)} of ` +
              `${dollars(route.spendDailyCapCents)} spent today by ` +
              `people you shared it with\n`
          : `  ${route.service}: not shared, so nobody else can spend on it\n`,
      );
    }
    io.out("  your own jobs on these are not counted here and have no cap.\n");
  }

  const usage = budgets.usage(now);
  const entries = await ingress.read();
  io.out("\ncommunity work done for others\n");
  io.out(
    `  ${String(usage.hour)} in the last hour (cap ${String(usage.limits.maxJobsPerHour)}), ` +
      `${String(usage.day)} today (cap ${String(usage.limits.maxJobsPerDay)})\n`,
  );
  for (const line of brakeLines(
    entries,
    now,
    {
      ...usage.limits,
      maxImageBytes: loaded.config.community.maxImageBytes,
    },
    paths.config,
  )) {
    io.out(`  ${line}\n`);
  }
  /* Said, so a count that stops rising is not read as a count still guarding
     a service it no longer counts (owl, #15096). Same predicate as the
     runner's `#countsTowardJobCaps`, read from the same resolved routes. */
  if (!loaded.config.community.countTeamJobs) {
    for (const route of metered) {
      if (
        route.offerScope !== "team" ||
        !route.spendAcknowledged ||
        route.spendDailyCapCents === undefined
      ) {
        continue;
      }
      io.out(
        `  your team's jobs on ${route.service} are not counted here — its ` +
          `daily spend ceiling bounds them\n`,
      );
    }
  }
  const prompts = entries.filter((entry) => entry.type === "prompt");
  const outcomes = entries.filter((entry) => entry.type === "outcome");
  io.out("\nthis device has run\n");
  io.out(
    `  ${String(prompts.length)} prompts, ` +
      `${String(outcomes.filter((o) => o.outcome === "ok").length)} ok, ` +
      `${String(outcomes.filter((o) => o.outcome === "error").length)} failed, ` +
      `${String(outcomes.filter((o) => o.outcome === "refused").length)} refused\n`,
  );
  io.out(
    `  full log: ${paths.ingressLog} — \`byollm logs\` reads it\n` +
      `  other people's prompts are kept ` +
      `${String(loaded.config.ingress.communityPromptDays)} days, then hashed\n`,
  );
  return 0;
}

/**
 * Which community brake fired in the last hour, and how to release it — 10-22.
 *
 * Lis's jobs stopped and this screen showed *"20 in the last hour (cap 20)"*
 * under a metered line reading $0.80 of $25.00: every fact was there and none
 * of them said which one had refused her, or what to type. One line per brake
 * that fired, with its count, the limit it hit and the command that moves it.
 * A brake that has not fired says nothing — a cap nobody reached is not news.
 */
function brakeLines(
  entries: readonly IngressEntry[],
  now: number,
  limits: Pick<
    CommunityBudget,
    "maxJobsPerHour" | "maxJobsPerDay" | "maxPayloadChars" | "maxImageBytes"
  >,
  configPath: string,
): string[] {
  const counts = new Map<BudgetRefusal, number>();
  for (const entry of entries) {
    if (entry.type !== "outcome" || entry.brake === undefined) continue;
    if (entry.at < now - 3_600_000) continue;
    counts.set(entry.brake, (counts.get(entry.brake) ?? 0) + 1);
  }
  const why: Record<BudgetRefusal, string> = {
    "hourly-cap":
      `hourly cap (${String(limits.maxJobsPerHour)}) — raise it: ` +
      "byollm budget community --per-hour N",
    "daily-cap":
      `daily cap (${String(limits.maxJobsPerDay)}) — raise it: ` +
      "byollm budget community --per-day N",
    "payload-too-large":
      `payload limit (${String(limits.maxPayloadChars)} characters) — ` +
      `community.maxPayloadChars in ${configPath}`,
    "ledger-untrusted":
      "its record of community work cannot be read — see " +
      '"bookkeeping this device cannot read" above',
    "image-bytes":
      `image limit (${String(limits.maxImageBytes)} bytes a job) — ` +
      `community.maxImageBytes in ${configPath}`,
  };
  return [...counts].map(
    ([brake, count]) =>
      `refused ${String(count)} in the last hour: ${why[brake]}`,
  );
}

// -- log ---------------------------------------------------------------------

/**
 * Where a job's time went, when the device recorded it — B195.
 *
 * Todd asked how much of a slow job is *"waiting on claude and gpt vs resource
 * utilization"*. `durationMs` alone cannot answer that: the clock starts on the
 * first line of the backend's `execute()`, so spawn, the vendor wait and
 * reading the answer are one number.
 *
 * Printed as an aside on the same line rather than as its own block, because it
 * is a refinement of the duration standing next to it and not a separate fact.
 *
 * **`waiting` is a BOUND, not an attribution**, and the word is chosen for
 * that: it is the child's own startup plus its first vendor response, and those
 * are not separable from outside the child. A CLI that prints a banner before
 * it calls anybody would show a small number for a reason that has nothing to
 * do with a vendor.
 *
 * Nothing is printed for an entry that carries neither — every line written
 * before this landed, and every call that died before it spawned.
 */
function split(entry: {
  spawnMs?: number | undefined;
  firstOutputMs?: number | undefined;
}): string {
  const parts: string[] = [];
  if (entry.spawnMs !== undefined) parts.push(`spawn ${String(entry.spawnMs)}`);
  if (entry.firstOutputMs !== undefined) {
    parts.push(`waiting ${String(entry.firstOutputMs)}`);
  }
  return parts.length === 0 ? "" : ` (${parts.join(", ")})`;
}

async function commandLog(
  paths: DaemonPaths,
  args: readonly string[],
  io: CliIo,
): Promise<ExitCode> {
  const full = args.includes("--full");
  const nIndex = args.findIndex((arg) => arg === "-n" || arg === "--lines");
  const limit =
    nIndex === -1 ? 20 : Math.max(1, Number(args[nIndex + 1] ?? "20") || 20);

  const { ingress } = await context(paths);
  const entries = await ingress.read();
  const shown = entries.slice(-limit);

  if (shown.length === 0) {
    io.out("nothing has run on this device yet\n");
    return 0;
  }

  /**
   * Which backend ran each job — B064 step 3.
   *
   * The outcome entry does not carry it and the prompt entry does, and a
   * prompt is always written before its own outcome
   * ({@link MUSTS.INGRESS_LOGGED_BEFORE_EXECUTION} puts it before the backend
   * is touched at all). So walking in order is enough, and this needs no
   * second field on the wire or in the log.
   *
   * It matters because the remedy is per-backend: "raise `num_predict`" is
   * useful for Ollama and meaningless for a subscription CLI, and telling an
   * owner to turn a knob that does not exist is worse than saying nothing.
   */
  const ranOn = new Map<string, BackendId>();

  for (const entry of shown) {
    const at = new Date(entry.at).toISOString().replace("T", " ").slice(0, 19);
    if (entry.type === "prompt")
      ranOn.set(entry.jobId, entry.backendId as BackendId);
    if (entry.type === "outcome") {
      const backendId = ranOn.get(entry.jobId);
      const stopped =
        entry.stop === undefined || backendId === undefined
          ? undefined
          : stopLine(backendId, entry.stop, entry.stopKind);
      io.out(
        `${at}  ${entry.outcome.padEnd(8)} ${entry.jobId}` +
          (entry.durationMs === undefined
            ? ""
            : ` ${String(entry.durationMs)}ms${split(entry)}`) +
          `${entry.detail === undefined ? "" : `  ${stripControlChars(entry.detail)}`}\n` +
          /* Its own line, indented under the outcome: this is the sentence
             the owner is meant to act on, and appending it to a line that
             already carries an id and a duration is how it gets skimmed. */
          (stopped === undefined ? "" : `             ${stopped}\n`),
      );
      continue;
    }

    /**
     * The memory guard's decisions — B080.
     *
     * Rendered here rather than left to `jq` because this is the log an owner
     * is pointed at, and a decision nobody can read is the tuning data
     * byollm_022 asked for sitting in a file nobody opens. Admits included:
     * the question the 2 GB floor needs answered is how close the admits ran,
     * and a log of refusals alone cannot answer it.
     */
    /**
     * A job's tool calls, nested under it — byollm_012 §9: "an owner can read
     * every request their model made of any site". The arguments are the
     * model's words and the site's tool name is the site's, so both are
     * stripped of control characters like a prompt.
     */
    if (entry.type === "tool-call") {
      io.out(
        `             tool call ${String(entry.seq)} ${stripControlChars(entry.name)}` +
          (entry.arguments === undefined
            ? `  arguments not retained (${String(entry.argumentsChars)} chars, ` +
              `sha256 ${entry.argumentsHash.slice(0, 16)}…)`
            : `  ${stripControlChars(full ? entry.arguments : entry.arguments.slice(0, 90))}`) +
          "\n",
      );
      continue;
    }
    if (entry.type === "tool-outcome") {
      io.out(
        `             tool call ${String(entry.seq)} ${entry.outcome}` +
          (entry.chars === undefined
            ? ""
            : `  ${String(entry.chars)} chars, sha256 ${(entry.contentHash ?? "").slice(0, 16)}…`) +
          (entry.detail === undefined
            ? ""
            : `  ${stripControlChars(entry.detail)}`) +
          "\n",
      );
      continue;
    }
    if (entry.type === "tool-dropped") {
      io.out(
        `             tool result DROPPED  ${stripControlChars(entry.why)}\n`,
      );
      continue;
    }
    /* An update's lines are the event reader's — `byollm logs` — and the
       service log's (#9594). This reader's subject is what ran. */
    if (entry.type === "update") continue;

    if (entry.type === "claim") {
      io.out(`${at}  ${"claimed".padEnd(8)} ${entry.jobId} ${entry.kind}\n`);
      continue;
    }

    if (entry.type === "memory") {
      const gb = gigabytes;
      io.out(
        `${at}  ${(entry.admit ? "admit" : "REFUSE").padEnd(8)} ` +
          entry.backendId +
          (entry.availableBytes === undefined
            ? ""
            : `  ${gb(entry.availableBytes)} free`) +
          `  pressure ${entry.pressure}` +
          `  ${stripControlChars(entry.why)}\n`,
      );
      continue;
    }

    io.out(
      `${at}  ${entry.audience.padEnd(7)} ${entry.kind} ` +
        `via ${entry.backendId}:${entry.model}  for ${entry.owner} ` +
        `@ ${new URL(entry.origin).host}\n`,
    );
    if (entry.prompt === undefined) {
      // Retention removed the text. Say so — a blank line here would read as
      // "empty prompt", and zero must never look like unknown.
      io.out(
        `           prompt not retained (${String(entry.promptChars)} chars, ` +
          `sha256 ${entry.promptHash.slice(0, 16)}…)\n`,
      );
    } else if (full) {
      io.out(`${indent(stripControlChars(entry.prompt))}\n`);
    } else {
      const firstLine = entry.prompt.split("\n")[0] ?? "";
      io.out(
        `           ${stripControlChars(firstLine.slice(0, 90))}` +
          `${entry.prompt.length > 90 ? "…" : ""}\n`,
      );
    }
  }
  if (!full) {
    io.out(`\n(${String(entries.length)} entries; --full for whole prompts)\n`);
  }
  return 0;
}

// -- logs --------------------------------------------------------------------

/** How often `--follow` looks at the file. A person is reading, not a meter. */
const FOLLOW_POLL_MS = 250;

/** What `byollm logs` says to arguments it cannot use. */
const LOGS_USAGE =
  `  byollm logs                 the last 20 events on this device\n` +
  `  byollm logs --tail <n>      the last n\n` +
  `  byollm logs --follow        and keep printing as they happen\n` +
  `  byollm logs --job <id>      one job (a prefix of its id is enough)\n`;

/**
 * `byollm logs` — see {@link LogRenderer} for what it prints and why.
 *
 * Reads the file itself rather than through {@link context}: it needs the
 * log's path and nothing else, and a console reading a log should not stop
 * working because a config somebody is mid-way through editing will not
 * parse.
 */
async function commandLogs(
  paths: DaemonPaths,
  args: readonly string[],
  io: CliIo,
  signal: AbortSignal | undefined,
): Promise<ExitCode> {
  let job: string | undefined;
  let tail: number | undefined;
  let follow = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    const [flag, inline] = arg.includes("=")
      ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
      : [arg, undefined];
    if (flag === "--follow" || flag === "-f") {
      follow = true;
      continue;
    }
    if (flag === "--job" || flag === "--tail" || flag === "-n") {
      const value = inline ?? args[(i += 1)];
      if (value === undefined || value === "" || value.startsWith("-")) {
        io.err(`byollm logs: ${flag} needs a value.\n\n${LOGS_USAGE}`);
        return 2;
      }
      if (flag === "--job") {
        job = value;
        continue;
      }
      if (!/^\d+$/.test(value) || Number(value) < 1) {
        io.err(
          `byollm logs: ${flag} takes a number of lines, and got ` +
            `${JSON.stringify(stripControlChars(value))}.\n\n${LOGS_USAGE}`,
        );
        return 2;
      }
      tail = Number(value);
      continue;
    }
    io.err(
      `byollm logs does not know ${JSON.stringify(stripControlChars(arg))}.\n\n${LOGS_USAGE}`,
    );
    return 2;
  }

  /* Whole lines only: a slice that ends mid-line keeps its tail for the next
     read, so `--follow` never parses half an entry and drops it. */
  let offset = 0;
  let pending = Buffer.alloc(0);
  const readNew = async (): Promise<IngressEntry[]> => {
    let size: number;
    try {
      size = (await stat(paths.ingressLog)).size;
    } catch {
      return [];
    }
    if (size < offset) {
      /* Retention rewrote the file, or the owner deleted it. What is there
         now was already printed or is older than what was. */
      offset = size;
      pending = Buffer.alloc(0);
      return [];
    }
    if (size === offset) return [];
    const handle = await open(paths.ingressLog, "r");
    let chunk: Buffer;
    try {
      chunk = Buffer.alloc(size - offset);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      chunk = chunk.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
    offset += chunk.length;
    const bytes = Buffer.concat([pending, chunk]);
    const end = bytes.lastIndexOf(0x0a);
    pending = bytes.subarray(end + 1);
    if (end === -1) return [];
    return bytes
      .subarray(0, end)
      .toString("utf8")
      .split("\n")
      .map(parseIngressLine)
      .filter((entry): entry is IngressEntry => entry !== undefined);
  };

  const renderer = new LogRenderer();
  const entries = await readNew();
  const lines = entries.map((entry) => renderer.render(entry));

  const header = `${paths.ingressLog} — times UTC, newest last\n`;
  const waitForMore = (): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, FOLLOW_POLL_MS);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });

  if (job === undefined) {
    io.out(header);
    if (lines.length === 0) io.out("nothing in this device's log yet\n");
    for (const line of lines.slice(-(tail ?? 20))) io.out(`${line}\n`);
    if (!follow) return 0;
    io.out("following — Ctrl-C to stop\n");
    while (signal?.aborted !== true) {
      await waitForMore();
      for (const entry of await readNew()) {
        io.out(`${renderer.render(entry)}\n`);
      }
    }
    return 0;
  }

  const prefix = job;
  const matches = jobsMatching(entries, prefix);
  if (matches.length > 1) {
    io.err(
      `${String(matches.length)} jobs in this device's log start ` +
        `${JSON.stringify(stripControlChars(prefix))} — give more of the id:\n` +
        matches
          .map(
            (m) =>
              `  ${m.jobId}${m.site === undefined ? "" : `  from ${stripControlChars(m.site)}`}\n`,
          )
          .join(""),
    );
    return 2;
  }
  let target = matches[0];
  if (target === undefined && !follow) {
    io.out(
      `no line in this device's log names a job starting ` +
        `${JSON.stringify(stripControlChars(prefix))}.\n` +
        `This device never claimed it — or the log was deleted since.\n`,
    );
    return 1;
  }

  const mine: IngressEntry[] = [];
  const show = (rendered: readonly string[]): void => {
    for (const line of rendered) io.out(`${line}\n`);
  };
  if (target !== undefined) {
    const found = target;
    io.out(
      `job ${stripControlChars(found.jobId)}` +
        `${found.site === undefined ? "" : ` from ${stripControlChars(found.site)}`}\n` +
        header,
    );
    const rendered: string[] = [];
    entries.forEach((entry, i) => {
      if (!isOf(entry, found)) return;
      mine.push(entry);
      rendered.push(lines[i] ?? "");
    });
    show(tail === undefined ? rendered : rendered.slice(-tail));
    const now = standing(mine, Date.now());
    io.out(`\nwhere it stands: ${now.text}\n`);
    if (!follow || now.settled) return 0;
  } else {
    io.out(
      `waiting for a job starting ${JSON.stringify(stripControlChars(prefix))}` +
        ` — Ctrl-C to stop\n`,
    );
  }

  if (target !== undefined) io.out("following — Ctrl-C to stop\n");
  while (signal?.aborted !== true) {
    await waitForMore();
    for (const entry of await readNew()) {
      const line = renderer.render(entry);
      if (target === undefined) {
        const [first] = jobsMatching([entry], prefix);
        if (first === undefined) continue;
        target = first;
        io.out(
          `job ${stripControlChars(first.jobId)}` +
            `${first.site === undefined ? "" : ` from ${stripControlChars(first.site)}`}\n` +
            header,
        );
      }
      if (!isOf(entry, target)) continue;
      mine.push(entry);
      io.out(`${line}\n`);
      if (entry.type === "outcome") {
        io.out(`\nwhere it stands: ${standing(mine, Date.now()).text}\n`);
        return 0;
      }
    }
  }
  return 0;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => `           ${line}`)
    .join("\n");
}

// -- allow / disallow (tombstones) --------------------------------------------

/**
 * Two commands that no longer exist, and why they will not be coming back.
 *
 * `byollm allow <site> <user>` kept a device-local list of people permitted
 * to run work here; `byollm disallow` removed one. Both were deleted on
 * 2026-08-26 (byollm_016 Amendments I and J).
 *
 * The reason is not simplification. **The user-granularity was illusory.** A
 * daemon cannot verify a foreign site's user identities, so an entry admitted
 * whatever that site asserted per job about who its user was — which is
 * precisely the unsigned per-job assertion Amendment G property 1 outlawed
 * for the cloud route, wearing an allowlist costume. Against a dishonest site
 * it gated nothing; against an honest one it second-guessed the only party
 * that owns the namespace.
 *
 * The git analogy that settled it: no git client keeps a local list of
 * permitted GitHub users. Who may push is GitHub's decision, made in
 * GitHub's namespace, enforced where the namespace lives. Blocking exists —
 * and you do it at GitHub.
 *
 * A tombstone rather than "unknown command", because somebody's fingers still
 * know these and an unknown-command error would send them to look for a typo.
 * It names where the capability went, which is the whole obligation of a
 * refusal.
 */
function commandRetiredAdmission(name: "allow" | "disallow", io: CliIo): 2 {
  io.err(
    `${wrap(
      `\`byollm ${name}\` is gone. This device no longer keeps its own list ` +
        `of who may use it — it could never check the names on that list, ` +
        `so the list only ever agreed with whoever was asking.`,
    )}\n\n` +
      `${wrap(
        `Membership lives with your relay now, and reaches this device one ` +
          `signed grant at a time. Add or remove people from your team page.`,
      )}\n\n` +
      `${wrap(
        `A device with no relay serves its owner and nobody else, which is ` +
          `what \`byollm status\` will tell you.`,
      )}\n`,
  );
  return 2;
}

// -- offer -------------------------------------------------------------------

/**
 * What a service's offer scope actually amounts to on this machine.
 *
 * **A request is not a state** (ruled 2026-08-26). Three things can narrow an
 * owner's request and each of them used to be invisible on the screen built
 * to show it: a subscription's terms, an unacknowledged spend, and — new with
 * Amendment J — having no relay to admit anybody.
 *
 * The third is the one worth spelling out. `team` means "whoever my relay
 * admits", and a device paired with nothing has no relay and therefore admits
 * nobody. That is not a bug to be fixed by widening; it is what direct mode
 * *is*, since nothing there could sign a statement about who a stranger is.
 * But a device printing "team" while serving one person is lying, so it says
 * both: what took effect, and what was asked for.
 */
function offerSummary(input: {
  readonly effective: "private" | "team";
  readonly configured: "private" | "team" | undefined;
  readonly hasRelay: boolean;
}): {
  /** The config's own word, so the two surfaces agree with the file. */
  readonly scope: "private" | "team";
  /** What that word means for a reader who does not know the vocabulary. */
  readonly audience: string;
  /** Why it is not what was asked for, when it is not. */
  readonly narrowedBy: string | undefined;
} {
  const { effective, configured, hasRelay } = input;
  if (effective === "team" && !hasRelay) {
    return {
      scope: "private",
      audience: "only you",
      narrowedBy:
        "no relay paired, so nothing here can admit anybody — " +
        "`byollm connect <relay>` to share it",
    };
  }
  if (effective === "private") {
    return {
      scope: "private",
      audience: "only you",
      narrowedBy:
        configured !== undefined && configured !== "private"
          ? `narrowed from ${configured} — see ! below`
          : undefined,
    };
  }
  return {
    scope: "team",
    audience: "you and the people your relay admits",
    narrowedBy: undefined,
  };
}

/**
 * Change who a backend is offered to.
 *
 * This exists because `resolveConfig` tells an owner to run it. A message that
 * names a command nobody wrote is worse than no message: it reads as though
 * the software has an answer when it does not.
 *
 * Widening a metered backend is the one path here that can cost real money, so
 * it is the one path that asks — and the question names the money rather than
 * asking whether the owner is "sure"
 * ({@link MUSTS.METERED_DEFAULTS_SELF}, {@link MUSTS.METERED_REQUIRES_CEILING}).
 */
async function commandOffer(
  paths: DaemonPaths,
  args: readonly string[],
  io: CliIo,
  serviceIo: ServiceIo,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ExitCode> {
  const [serviceKey, scope, ...rest] = args;
  if (serviceKey === undefined || scope === undefined) {
    io.err("usage: byollm offer <service> <private|team> [--cap <cents>]\n");
    return 2;
  }
  if (scope === "public") {
    /**
     * A tombstone, not a typo — refusals split by remedy.
     *
     * `public` was a real scope until 2026-08-26 and somebody's fingers still
     * know it, so it gets its own answer rather than being lumped in with a
     * misspelling. The reason is worth saying because it is the whole point
     * of removing it: `matchAudience` returned ALLOWED for a public service
     * **without consulting this device at all**, so the value was an off
     * switch for admission. Every scope that remains asks a question.
     */
    io.err(
      `${wrap(
        `\`public\` is gone. A service is offered to you alone, or to the ` +
          `people your relay admits — there is no longer a scope that runs a ` +
          `stranger's job without this device checking who they are.`,
      )}\n\n` +
        `\`byollm offer ${serviceKey} team\` shares it with your team.\n`,
    );
    return 2;
  }
  if (scope !== "private" && scope !== "team") {
    // `self, named` were the pre-alpha.44 words, and they survived inside a
    // string where the rename could not see them — the reason error text now
    // joins the one-vocabulary lint.
    io.err(`"${scope}" is not an offer scope — use private or team\n`);
    return 2;
  }

  const capIndex = rest.indexOf("--cap");
  let capCents: number | undefined;
  if (capIndex !== -1) {
    const raw = rest[capIndex + 1];
    const parsed = Number(raw);
    if (raw === undefined || !Number.isFinite(parsed) || parsed <= 0) {
      io.err("--cap takes a number of cents per day, greater than zero\n");
      return 2;
    }
    capCents = Math.round(parsed);
  }

  let raw: string;
  try {
    raw = await readFile(paths.config, "utf8");
  } catch {
    io.err(
      `no config at ${paths.config} — nothing to offer yet.\n` +
        "Write one, or run `byollm connect <url>` first.\n",
    );
    return 1;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    io.err(`${paths.config} is not valid JSON — fix it by hand first\n`);
    return 1;
  }
  const result = DaemonConfig.safeParse(parsed);
  if (!result.success) {
    io.err(`${paths.config} is not a valid byollm config — fix it first\n`);
    return 1;
  }

  const service = result.data.services[serviceKey];
  if (!service) {
    const known = Object.keys(result.data.services);
    io.err(
      `no service named "${serviceKey}" in ${paths.config}\n` +
        (known.length > 0 ? `configured: ${known.join(", ")}\n` : ""),
    );
    return 2;
  }

  const descriptor = backendDescriptor(service.type);
  const baseUrl = service.baseUrl ?? descriptor.defaultBaseUrl;
  // **With the model.** `resolveCost` reads three things and this call passed
  // two, so it and `resolveConfig` answered differently about the same
  // service — the shape this codebase keeps deleting, arriving in a signature.
  //
  // What it cost: `glm-5.2:cloud` on `http://127.0.0.1:11434/v1` is metered,
  // because the `:cloud` tag means the work leaves the machine whatever the
  // address says. Without the model this saw a loopback URL, called it free,
  // required no consent, and wrote `offer: "team"` with no spend block. The
  // command then reported success truthfully — and the daemon, reading the
  // same service *with* the model, narrowed it straight back and told the
  // owner to run the command they had just run.
  // One decision, two views: `classifyCost` answers what it costs *and* why,
  // so a consent sentence can never describe a classification the code did
  // not make.
  const reason = classifyCost(service.type, baseUrl, service.model);
  const cost = reason.cost;
  const widening = scope !== "private";

  /**
   * The fundamental refusal runs first — ruled 2026-08-25.
   *
   * This check used to sit below the `--cap` one, and the ordering told
   * somebody the wrong thing twice. `byollm offer my-claude team --cap 2500`
   * answered "sharing it costs you nothing. Drop --cap" — advice whose whole
   * premise is that sharing is possible. Follow it, re-run, and only then
   * learn the service cannot be offered at all.
   *
   * A fixable detail must never precede an unfixable fact. The ceiling is a
   * flag somebody can drop; a subscription's terms are not a thing they can
   * negotiate, and a message that leads with the flag has buried the answer
   * behind an errand.
   *
   * Named by the service, not by the registry label. The label belongs in the
   * sentence — a subscription's cost *is* the registry's word — but the
   * subject is what the owner typed. "Claude CLI (your subscription) runs on
   * your own subscription" both stuttered and answered a question about a
   * service the owner never named.
   */
  if (cost === "subscription" && widening) {
    io.err(
      `${wrap(
        `${serviceKey} runs on ${backendName(service.type)}, a subscription ` +
          `whose terms cover your work and nobody else's. It cannot be ` +
          `offered to other people.`,
      )}\n`,
    );
    return 1;
  }

  /**
   * **A flag this path will not use is an error, not a shrug.**
   *
   * `--cap` was parsed, validated, and then reached only the metered branch.
   * Ask to share a service this command believes is free and the ceiling
   * vanished silently — which is exactly what happened when the cost
   * calculation disagreed with the daemon's: the owner passed a ceiling, was
   * told the share succeeded, and got neither.
   *
   * Refusing costs one message and removes a class where a command accepts an
   * instruction it has no intention of following.
   *
   * **No class names.** This said "my-ollama is free-class" and "my-claude is
   * subscription-class", which is this codebase's vocabulary on somebody
   * else's screen — nobody's mental model has classes in it. A refusal says
   * what the class *means*: it runs on this machine, or it is not being
   * shared.
   *
   * And it ends with the command to run, because an error message is
   * documentation that arrives at the moment somebody needs it. "Drop --cap"
   * describes an edit; the line under it can be pasted.
   */
  if (capCents !== undefined && !(cost === "metered" && widening)) {
    const because =
      cost === "metered"
        ? "is not being shared, so nothing would spend against it"
        : "runs on this machine, so sharing it costs you nothing";
    io.err(
      `${wrap(`--cap sets a daily spend ceiling, and ${serviceKey} ${because}.`)}\n` +
        `Drop --cap: \`byollm offer ${serviceKey} ${scope}\`\n`,
    );
    return 2;
  }

  if (cost === "metered" && widening) {
    const cap = capCents ?? service.spend?.dailyCapCents;
    if (cap === undefined) {
      io.err(
        `${descriptor.label} bills you per token, so sharing it needs a daily\n` +
          "ceiling. Add one: `byollm offer " +
          `${serviceKey} ${scope} --cap <cents>\`\n`,
      );
      return 2;
    }

    const dollars = (cap / 100).toFixed(2);
    // **Consent names the thing consented to, and the reason it is true.**
    //
    // This read "This lets other people's jobs run on Any OpenAI-compatible
    // server, which bills your account per token" — wrong twice. The registry
    // label is the *type*, not the service somebody is about to share; and
    // the type does not bill per token, since an owner's local qwen is the
    // same type and costs only electricity. So the sentence named the wrong
    // object and gave a reason its reader could check and find false.
    //
    // A label may classify. It may not be the object of consent.
    const where = service.baseUrl ?? descriptor.defaultBaseUrl;
    const confirmed = await io.confirm(
      `\nThis lets other people's jobs run on ${serviceKey}:\n` +
        `  ${service.model}${where === undefined ? "" : ` at ${where}`}\n\n` +
        // Wrapped, because the reason is assembled from a rule and cannot be
        // hard-wrapped where it is written. An unwrapped consent sentence runs
        // to 150 columns in a terminal, and a wrapped-by-the-terminal sentence
        // is one somebody skims.
        `${wrap(`It bills your account per token because ${reason.because}.`)}\n\n` +
        `${wrap(`You would be paying for their work, up to $${dollars} a day, every day, until you change it. Spending stops at that ceiling and resumes the next day.`)}\n\n` +
        `Offer ${serviceKey} to your team?`,
    );
    if (!confirmed) {
      io.out("nothing changed\n");
      return 0;
    }

    result.data.services[serviceKey] = {
      ...service,
      offer: scope,
      spend: {
        centsPerMillionTokens: service.spend?.centsPerMillionTokens ?? 1500,
        ...service.spend,
        acknowledged: true,
        dailyCapCents: cap,
      },
    };
  } else {
    result.data.services[serviceKey] = {
      ...service,
      offer: scope,
      // Narrowing back to `self` withdraws the consent too, so a later
      // widening has to be agreed to again rather than inherited.
      ...(cost === "metered" && !widening && service.spend !== undefined
        ? { spend: { ...service.spend, acknowledged: false } }
        : {}),
    };
  }

  await writeConfig(paths.config, result.data);

  const written = result.data.services[serviceKey].spend?.dailyCapCents;
  io.out(
    `${serviceKey} is now offered to ${scope}` +
      (written === undefined || !widening
        ? ""
        : `, capped at ${dollars(written)} a day`) +
      "\n",
  );
  await pickUpTheChange(paths, io, serviceIo, env);
  return 0;
}

/**
 * The line every config-writing command ends with — 10-22.
 *
 * A running daemon reads its config once, at start, so a command that writes
 * config has changed a file and nothing else. Under a box's supervisor it is
 * told (B207); under a laptop's background service the owner is handed the
 * pair that picks it up. `services manage` says the same through
 * `writeManaged`; `offer` said nothing at all until `budget` needed this, and
 * a command that raised a cap the running daemon cannot see would have been
 * the brake staying on with a screen saying it had come off.
 */
async function pickUpTheChange(
  paths: DaemonPaths,
  io: CliIo,
  serviceIo: ServiceIo,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const told = tellSupervisor(undefined, env);
  if (told === "told") {
    io.out(
      "\nTold the supervisor — this device is picking the change up now.\n",
    );
    return;
  }
  if (told === "gone") {
    io.out(
      "\nThis device's supervisor is not answering, so nothing is serving the\n" +
        "new configuration yet. Restarting the device picks it up.\n",
    );
    return;
  }
  if (await serviceIsInstalled(serviceTarget(paths, serviceIo))) {
    io.out(
      "\nThe background service is running with the config it started on.\n" +
        "  byollm stop && byollm start    pick this up\n",
    );
  }
}

// -- budget -------------------------------------------------------------------

const BUDGET_USAGE =
  "usage: byollm budget community [--per-hour N] [--per-day N] " +
  "[--count-team-jobs yes|no]\n";

/**
 * The community job caps, set without editing JSON — 10-22.
 *
 * Lis's jobs on Todd's shared glm-5.2 stopped at twenty an hour, and the only
 * way to move that number was `community.maxJobsPerHour` in a file nobody had
 * been told about. Status now names the brake and this command; this command
 * is what it names.
 *
 * Only the three settings somebody is sent here to change. The wall-clock,
 * output and payload ceilings stay in the file: nothing says to raise them,
 * and a command offering every knob invites raising the ones that protect the
 * machine rather than the ones that ration it.
 */
async function commandBudget(
  paths: DaemonPaths,
  args: readonly string[],
  io: CliIo,
  serviceIo: ServiceIo,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ExitCode> {
  const [scope, ...flags] = args;
  if (scope !== "community") {
    io.err(BUDGET_USAGE);
    return 2;
  }

  const changes: { perHour?: number; perDay?: number; countTeam?: boolean } =
    {};
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i];
    const value = flags[i + 1];
    if (flag === "--per-hour" || flag === "--per-day") {
      // A whole number above zero, and nothing else: `Number("")` is 0,
      // `Number("1e2")` is 100, and a cap of 0 is not "unlimited" but "refuse
      // everybody", which nobody reaches for by typing it.
      if (
        value === undefined ||
        !/^[0-9]+$/.test(value) ||
        Number(value) <= 0
      ) {
        io.err(
          `${flag} takes a whole number of jobs, greater than zero` +
            (value === undefined ? "" : ` — not "${value}"`) +
            "\n",
        );
        return 2;
      }
      if (flag === "--per-hour") changes.perHour = Number(value);
      else changes.perDay = Number(value);
      continue;
    }
    if (flag === "--count-team-jobs") {
      if (value !== "yes" && value !== "no") {
        io.err("--count-team-jobs takes yes or no\n");
        return 2;
      }
      changes.countTeam = value === "yes";
      continue;
    }
    io.err(`unknown option "${flag ?? ""}"\n${BUDGET_USAGE}`);
    return 2;
  }

  let raw: string;
  try {
    raw = await readFile(paths.config, "utf8");
  } catch {
    io.err(
      `no config at ${paths.config} — nothing to set a budget on yet.\n` +
        "Run `byollm setup` first.\n",
    );
    return 1;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    io.err(`${paths.config} is not valid JSON — fix it by hand first\n`);
    return 1;
  }
  const result = DaemonConfig.safeParse(parsed);
  if (!result.success) {
    io.err(`${paths.config} is not a valid byollm config — fix it first\n`);
    return 1;
  }

  const community = result.data.community;
  const changed = Object.keys(changes).length > 0;
  if (changed) {
    result.data.community = {
      ...community,
      ...(changes.perHour === undefined
        ? {}
        : { maxJobsPerHour: changes.perHour }),
      ...(changes.perDay === undefined
        ? {}
        : { maxJobsPerDay: changes.perDay }),
      ...(changes.countTeam === undefined
        ? {}
        : { countTeamJobs: changes.countTeam }),
    };
    await writeConfig(paths.config, result.data);
  }

  const now = result.data.community;
  io.out(
    `other people's jobs on this device: up to ` +
      `${String(now.maxJobsPerHour)} an hour, ${String(now.maxJobsPerDay)} a day\n` +
      (now.countTeamJobs
        ? "  your team's jobs on metered services you shared count toward these\n"
        : "  your team's jobs on metered services you shared do not count toward\n" +
          "  these — the service's daily spend ceiling bounds them\n"),
  );
  if (!changed) {
    io.out(`\n${BUDGET_USAGE.replace("usage: ", "change it: ")}`);
    return 0;
  }
  await pickUpTheChange(paths, io, serviceIo, env);
  return 0;
}

// -- forget -------------------------------------------------------------------

async function commandForget(
  paths: DaemonPaths,
  args: readonly string[],
  io: CliIo,
): Promise<ExitCode> {
  const target = args[0];
  if (target === undefined) {
    io.err("usage: byollm forget <app-url>\n");
    return 2;
  }
  const pairings = new Pairings(paths.pairings);
  await pairings.load();
  reportSkipped(pairings, io);
  const removed = await pairings.remove(normalizeOrigin(target));
  io.out(
    removed
      ? `forgot ${normalizeOrigin(target)} — the app may still list this runner ` +
          `until you revoke it there too\n`
      : `not paired with ${normalizeOrigin(target)}\n`,
  );
  return 0;
}

// -- sites / approve ---------------------------------------------------------

/**
 * Which sites this machine serves, which are waiting on an answer, and which
 * it has served before — V1-1.
 *
 * The pinned fingerprints were already in `byollm status`; what was missing
 * was the *question*. A site the upstream added arrives on a heartbeat, and
 * before V1-1 it was simply pinned — so the one screen where somebody could
 * have compared a fingerprint never existed. This is that screen.
 */
async function commandSites(paths: DaemonPaths, io: CliIo): Promise<ExitCode> {
  const pairings = new Pairings(paths.pairings);
  await pairings.load();
  reportSkipped(pairings, io);

  const list = pairings.list();
  if (list.length === 0) {
    io.out("not paired with anything — run `byollm connect`\n");
    return 0;
  }

  /**
   * What this device serves, and what it still holds a key for.
   *
   * The waiting queue is gone with `byollm approve` (Amendment K) — there is
   * nothing here to answer any more, so this reports rather than asks.
   *
   * The pinned-but-not-offered rows stay, and they matter more now than they
   * did. A key kept for a site nobody is mentioning is exactly what somebody
   * should be able to see they are still holding, and with site policy moved
   * to the account it is the only place that list is visible on the machine.
   */
  for (const pairing of list) {
    io.out(`${pairing.origin}\n`);
    const served = Object.entries(pairing.sites);
    if (served.length === 0) io.out("  (serving nothing right now)\n");
    for (const [, site] of served) {
      io.out(`  serving  ${fingerprint(site.identity)}\n`);
    }
    for (const id of Object.keys(pairing.known ?? {})) {
      if (id in pairing.sites) continue;
      io.out(`  pinned   ${id} (not offered right now)\n`);
    }
  }
  return 0;
}

/**
 * `byollm approve`, retired — byollm_016 Amendment K.
 *
 * The device no longer decides which sites it serves. That is the largest
 * single reduction in device-side control in this design and it is
 * deliberate: site policy moves at account speed, where the person changing
 * it is signed in and can see what they are changing.
 *
 * What the machine kept is the pairing ceremony — where a human compares a
 * fingerprint — the pinning that refuses a key moving under an id, and the
 * grant check that refuses work no control plane signed for. What it gave up
 * is the per-site yes.
 *
 * The tombstone says so plainly rather than pointing at a replacement
 * command, because there is no replacement on this machine. It names the
 * levers that remain, since a refusal with nothing to do about it is noise.
 */
function commandRetiredApprove(io: CliIo): 2 {
  io.err(
    `${wrap(
      "`byollm approve` is gone. Which sites this device serves is decided " +
        "in your dashboard now, not here — and the first job from a new one " +
        "says so in `byollm run`, with its fingerprint.",
    )}\n\n` +
      `${wrap(
        "This device still refuses work no grant was signed for, still " +
          "refuses a site key that changes under an id it pinned, and still " +
          "stops entirely on `byollm stop`.",
      )}\n`,
  );
  return 2;
}

// -- backends ------------------------------------------------------------------

/**
 * `byollm services manage` — the one screen, B100a.
 *
 * A thin caller on purpose. The conversation belongs to `services-manage.ts`
 * because `setup` runs the same one, and the two of them differ in exactly
 * two things: setup asks a device name first and finishes by pairing, and
 * this one starts from the config that is already there.
 *
 * **The starting state is the whole difference, and it is what makes this one
 * screen rather than two.** Todd: re-running *"shows what is already there"* —
 * current services pre-marked, with their shares and their caps — so somebody
 * who ran setup a month ago changes one row instead of rebuilding the list.
 */
async function commandServicesManage(
  paths: DaemonPaths,
  io: CliIo,
  rest: readonly string[],
  signal?: AbortSignal,
  /* The environment the supervisor is read from — B241. Threaded rather than
     read from the global so a test can say "there is a supervisor" without
     announcing it to every other test file in the process. */
  env: NodeJS.ProcessEnv = process.env,
): Promise<ExitCode> {
  if (rest.length > 0) {
    io.err(
      `byollm services manage takes no arguments, and got ` +
        `${rest.map((arg) => JSON.stringify(arg)).join(" ")}.\n`,
    );
    return 2;
  }
  const terminal = terminalIo(
    (text) => {
      io.out(text);
    },
    (text) => {
      io.err(text);
    },
  );
  try {
    return await manageWith(paths, io, terminal, signal, env);
  } catch (error) {
    return endedOrThrow(error, io);
  } finally {
    terminal.close();
  }
}

/**
 * `byollm services add-models` — #12050, rule 34, ruled on #11174 line 7 i.
 *
 * Beside `services manage`, and as thin. The work is `add-models.ts`'s, and
 * setup asks the same question through the same function. Each model is
 * checked with the call `byollm model` makes — the backend's canary, through
 * `backendFor` — before it is written.
 */
async function commandServicesAddModels(
  paths: DaemonPaths,
  io: CliIo,
  rest: readonly string[],
  codex: CodexSource,
): Promise<ExitCode> {
  if (rest.length > 0) {
    io.err(
      `byollm services add-models takes no arguments, and got ` +
        `${rest.map((arg) => JSON.stringify(arg)).join(" ")}.\n`,
    );
    return 2;
  }
  const terminal = terminalIo(
    (text) => {
      io.out(text);
    },
    (text) => {
      io.err(text);
    },
  );
  const proves = backendVerifier((id) => backendFor({ type: id }));
  try {
    const result = await addModels({
      configPath: paths.config,
      io: terminalFace(terminal),
      verifier: async (id, model) => ({
        installed: true,
        ...(await proves(id, model)),
      }),
      codex,
    });
    return result.code;
  } catch (error) {
    return endedOrThrow(error, io);
  } finally {
    terminal.close();
  }
}

async function manageWith(
  paths: DaemonPaths,
  io: CliIo,
  terminal: TerminalIo,
  signal?: AbortSignal,
  /* The environment the supervisor is read from — B241, threaded rather than
     taken from the global. */
  env: NodeJS.ProcessEnv = process.env,
): Promise<ExitCode> {
  const existing = await readExistingConfig(paths.config);
  const outcome = await manageServices({
    io: terminalFace(terminal),
    existing: existing?.services ?? {},
  });
  if (!outcome.decided) return 1;
  if (
    !(await writeManaged(
      paths.config,
      terminal,
      existing?.rest ?? {},
      outcome,
      env,
    ))
  )
    return 1;

  io.out(`\nWrote ${paths.config}\n${summarise(outcome).join("\n")}\n`);
  /**
   * The daemon is told, or the screen is a screen about a file.
   *
   * A running daemon read its config at start. Somebody who just turned a
   * service on and watched the file be written has every reason to think the
   * device now offers it, and until a restart it does not — which is the
   * "wizard that stops one step from done reads as done" defect, one command
   * along.
   *
   * Said rather than done: restarting a daemon mid-job is not this command's
   * to decide, and `stop && start` is the pair that already exists.
   */
  /* Under a supervisor, TELL it rather than printing a pair of commands a box
     does not have — B207, duty three. `serviceIsInstalled` is false on a box,
     so before this the screen said nothing at all and the box picked the
     config up only on the supervisor's next retry, up to a minute later. */
  /* `writeManaged` has already told a supervisor, if there is one — B207. This
     is the other world: a systemd/launchd service, which nothing signals. */
  const installed =
    supervisorPid(env) === undefined &&
    (await serviceIsInstalled(serviceTarget(paths, defaultServiceIo())));
  if (installed) {
    io.out(
      "\nThe background service is running with the config it started on.\n" +
        "  byollm stop && byollm start    pick this up\n",
    );
  }
  return signal?.aborted === true ? 1 : 0;
}

async function commandServices(
  paths: DaemonPaths,
  io: CliIo,
  service: ServiceIo,
  probeImagesNow = false,
): Promise<ExitCode> {
  /**
   * A fresh machine gets a next step, not an error — byollm_020.
   *
   * `services` is the only list now, and on a machine with no config it used
   * to fall through to a config read that fails. The command it replaced said
   * "run `byollm setup`", which is the one useful thing to say to somebody
   * who has just installed this and typed the obvious command. Losing that
   * sentence in a rename would be the rename costing a first impression.
   *
   * And the rename did lose it. With no file, `loadConfig` hands back
   * `DEFAULT_CONFIG`, so this listed an Ollama at 11434 nobody had configured,
   * probed it, and sent the reader to `byollm model` — which refused because
   * there was no config. Said before the probe, because a service that is in
   * no file is not one this machine offers.
   */
  const { loaded, configured, ingress, budgets, spend, spentGrants } =
    await context(paths);
  if (!configured) {
    io.out(
      "services\n" +
        `  (none — no config at ${paths.config})\n` +
        "\n" +
        NOT_SET_UP_HINT,
    );
    return 1;
  }
  const pairings = new Pairings(paths.pairings);
  await pairings.load();
  const hasRelay = pairings
    .list()
    .some((pairing) => pairing.controlPlanePublic !== undefined);
  const runner = new Runner({
    client: new ProtocolClient({ origin: "https://unused.invalid" }),
    runnerId: "local",
    owner: "local",
    daemonVersion: DAEMON_VERSION,
    loaded,
    budgets,
    spend,
    spentGrants,
    ingress,
    /* What the daemon learned, and nothing spent to learn it again unless
       asked: `services` is a command people run often (§5). */
    imageProbes: fileImageProbeStore(paths.imageProbes),
    probeImages: probeImagesNow ? "now" : "never",
  });

  const advertised = await runner.detectCapabilities();
  const advertisedKinds = new Set(advertised.map((c) => c.kind));

  io.out("services\n");
  for (const route of loaded.routes) {
    const ok = advertisedKinds.has(route.kind);
    const pays =
      route.cost === "free"
        ? "free (your electricity)"
        : route.cost === "subscription"
          ? "your subscription — locked to your work"
          : route.spendAcknowledged
            ? `metered — ${route.offerScope}, cap ${dollars(route.spendDailyCapCents ?? 0)}/day`
            : "metered — your money, not shared";
    /**
     * Who it is offered to — which this command did not say at all.
     *
     * It printed the kind, the service, the backend, the model, the address
     * and who pays, and left out the one fact somebody runs `byollm services`
     * to check. Found on 2026-08-26 when the question "is anything on this
     * machine offered publicly?" had to be answered by reading config.json:
     * the surface built to answer it could not, and the surface that could
     * was the file the daemon does not necessarily agree with.
     *
     * Effective, therefore, not configured — for the reason `status` carries
     * the same note. A `team` request that the spend rules narrowed to
     * `private` is a service shared with nobody, and printing the request
     * would be reporting an intention as a state.
     */
    const summary = offerSummary({
      effective: route.offerScope,
      configured: loaded.config.services[route.service]?.offer,
      hasRelay,
    });
    const offered =
      `offered to ${summary.audience}` +
      (summary.narrowedBy === undefined ? "" : ` (${summary.narrowedBy})`);
    io.out(
      `  ${ok ? "✓" : "✗"} ${route.kind.padEnd(14)} ` +
        `${route.service} — ${route.backendId}:${route.model}` +
        `${route.baseUrl === undefined ? "" : ` @ ${route.baseUrl}`}\n` +
        `      ${pays}\n` +
        `      ${offered}\n`,
    );
    // Why, and what to do about it — cloud_002's detection-first ruling.
    // "0 of 2 routes are healthy" is a true sentence that leaves the reader
    // exactly as stuck as before it was printed.
    /* A tool service the daemon reached but whose model failed the probe:
       the probe's own words, which say what the model did instead
       (byollm_012 §7, "sees why in `byollm services`"). */
    const toolsProbe =
      route.kind === "llm.tools"
        ? runner.toolsProbes.get(route.service)
        : undefined;
    /* An image service the daemon reached but whose probe failed, or that
       has not been probed: the probe's own words (byollm_021 §5) — "the
       model answered 'blue' — it is not reading images". */
    const imageProbe =
      route.kind === "llm.vision" || route.kind === "llm.image"
        ? { held: runner.imageProbes.get(`${route.service} ${route.kind}`) }
        : undefined;
    if (!ok && toolsProbe !== undefined && toolsProbe.kind !== "calls-tools") {
      io.out(`      ${stripControlChars(toolsProbe.why)}\n`);
    } else if (
      !ok &&
      imageProbe !== undefined &&
      imageProbe.held?.kind !== "passes"
    ) {
      io.out(
        `      ${
          imageProbe.held === undefined
            ? "not probed yet — `byollm services --probe-images` asks it " +
              "(on a metered service, one paid call)"
            : stripControlChars(imageProbe.held.why)
        }\n`,
      );
    } else if (!ok) {
      /**
       * Everything the probe learned, handed to the thing that explains it —
       * B098.
       *
       * The declared type because the finding is that it and the address can
       * disagree, and a diagnosis given only one of them cannot see it. The
       * `detail` because the probe that just ran is the only thing holding
       * the backend's own sentence, and this parameter had **no caller
       * passing it at all** — which is how "Nothing is listening" came to be
       * printed about servers that were answering.
       */
      const probed = runner.serviceStates.get(route.service)?.state;
      const detail =
        probed?.kind === "signed-out" ||
        probed?.kind === "blocked" ||
        probed?.kind === "not-answering"
          ? probed.detail
          : undefined;
      const hint = await diagnoseRoute({
        baseUrl: route.baseUrl,
        backendId: route.backendId,
        ...(detail === undefined ? {} : { detail }),
      });
      if (hint !== undefined) io.out(`      ${hint}\n`);
    }
  }
  /**
   * Off by default, and this is where an owner learns how to turn it on —
   * byollm_012 §7, byollm_021 §R2 guard (a). A plain upgrade advertises
   * nothing new, so the line says what to add rather than leaving the kind
   * to be discovered by reading a release note.
   */
  for (const [name, service] of Object.entries(loaded.config.services)) {
    if (service.kinds.includes("llm.tools")) continue;
    if (backendDescriptor(service.type).class !== "http") continue;
    io.out(
      `  i llm.tools      ${name} does not use sites' tools (off by default)\n` +
        `      to turn them on, add "llm.tools" to services.${name}.kinds in ` +
        `${paths.config}\n` +
        `      the tools run on the site; ${name}'s model reads what they ` +
        `return\n`,
    );
  }
  // **Withheld is shown, never merely absent** — the same obligation `status`
  // carries, in the command an owner runs when they are asking exactly this
  // question.
  for (const held of loaded.withheld) {
    io.out(
      `  … ${held.kind.padEnd(14)} no default — ${String(held.services.length)} services ` +
        `answer it (${held.services.join(", ")})\n` +
        `      a job naming one of them runs; a job naming none has nowhere ` +
        `to go\n` +
        `      set defaults.${held.kind} in ~/.byollm/config.json\n`,
    );
  }
  for (const problem of loaded.problems) {
    io.out(`  ! ${problem.where}: ${problem.message}\n`);
  }
  // What the build cannot do yet, said where the owner is looking.
  for (const notice of loaded.notices) {
    io.out(`  i ${notice}\n`);
  }
  // **This command speaks for the shell it runs in, not for the daemon.**
  //
  // It used to say "healthy and will be advertised", which is a promise only
  // the daemon can make — and on the machine that produced this change, it was
  // false. The daemon runs under launchd with launchd's own PATH; `claude`
  // lives in `~/.local/bin`; so a probe here found the CLI, reported it
  // healthy, and the daemon could not execute it. The device advertised
  // nothing, and the surface a person turns to for "why" was the one lying.
  //
  // PATH was that machine's divergence and the installer now captures it, but
  // it is one source among many: a different user, a different HOME, a
  // credential visible in a login shell and not to a background agent. So the
  // wording no longer claims to know what the daemon sees. Saying less is the
  // fix; claiming to speak for a process you are not is the bug.
  // From the daemon's own paths, never `homedir()`. The first version read
  // the real home while the rest of this command read `paths` — so under a
  // test, or anywhere `BYOLLM_HOME` differs, it answered about a different
  // machine's state than the one it was describing. Caught by the control
  // asserting the warning is *absent* when nothing is installed, which is the
  // half of the pair that is easy not to write.
  // Built from the same target `install` uses, so the two agree about where
  // the unit lives. The first version called `serviceIsInstalled(homedir())`,
  // which read the real home while the rest of this command read `paths` — it
  // answered about a different machine's state than the one it was
  // describing, and would have done so anywhere `BYOLLM_HOME` differs. Caught
  // by the control asserting the warning is *absent* when nothing is
  // installed, which is the half of that pair that is easy not to write.
  /**
   * Models this machine is serving that nothing points at — B100b.
   *
   * Todd pulled `smollm2:135m`, `ollama list` showed five models, and this
   * command showed the two his config names. Nothing on any byollm surface
   * said the other three existed or how to reach one.
   *
   * The reader has existed the whole time: `probeLocalServers` pulls model
   * ids from an OpenAI-shaped `/v1/models`, and `setup` calls it once. After
   * onboarding nothing did — another instrument with no reader.
   *
   * **Read for DISPLAY only.** Cost is classified from the owner's configured
   * value and never from a server's list, which `backends.ts` states in as
   * many words, so nothing here reaches the router.
   */
  const servers = await probeLocalServers();
  /**
   * A service whose type contradicts the server behind it — B116.
   *
   * Printed here rather than only guarded in the writer, because the configs
   * that have this are the ones written before the probe could tell: it is on
   * Todd's own machine right now, and nothing on any screen said so. Above
   * the spare-models block, because it is about a service that exists rather
   * than one that could.
   */
  for (const line of misTypedReport(
    misTypedServices({ services: loaded.config.services, servers }),
  )) {
    io.out(`${line}\n`);
  }

  for (const line of unusedModelsReport({
    servers,
    configured: Object.values(loaded.config.services).map((entry) => ({
      baseUrl: entry.baseUrl,
      model: entry.model,
    })),
  })) {
    io.out(`${line}\n`);
  }

  const installed = await serviceIsInstalled(serviceTarget(paths, service));
  io.out(
    `\n${String(advertised.length)} of ${String(loaded.routes.length)} services are ` +
      `healthy from this shell.\n` +
      (loaded.withheld.length > 0
        ? `${String(loaded.withheld.length)} kind(s) are withheld until you pick a default.\n`
        : "") +
      `A route that is not healthy is never offered to an app — the daemon does\n` +
      `not advertise what it cannot actually run.\n` +
      (installed
        ? `\nThis is your shell's view. The daemon runs under a service manager\n` +
          `with its own environment, so what it can reach may differ. Compare\n` +
          `with the device's page, and after installing a new CLI run\n` +
          `\`byollm stop && byollm start\` so the service picks up your PATH.\n`
        : ""),
  );
  return advertised.length === 0 ? 1 : 0;
}

// -- shared -------------------------------------------------------------------

async function context(paths: DaemonPaths): Promise<{
  loaded: Awaited<ReturnType<typeof loadConfig>>;
  /**
   * Whether the owner has written a config at all.
   *
   * `loadConfig` answers a missing file with `DEFAULT_CONFIG`, which is right
   * for a daemon that has to run on something and wrong for a screen: on a
   * machine nobody had set up, `services` listed the default's Ollama as if
   * somebody had chosen it, `model` then refused to touch a file that did not
   * exist, and `status` read `running`. The two commands that describe this
   * machine need "nothing written" and "this is what is written" told apart.
   */
  configured: boolean;
  ingress: IngressLog;
  budgets: Budgets;
  spend: SpendLedger;
  spentGrants: SpentGrants;
}> {
  const loaded = await loadConfig(paths.config);
  const configured = await access(paths.config).then(
    () => true,
    () => false,
  );
  const ingress = new IngressLog({
    path: paths.ingressLog,
    communityPromptDays: loaded.config.ingress.communityPromptDays,
    keepSelfPrompts: loaded.config.ingress.keepSelfPrompts,
  });
  const budgets = new Budgets(paths.budgets, loaded.config.community);
  await budgets.load(Date.now());
  const spend = new SpendLedger(paths.spend);
  // Loaded before the loop starts, so a restart inside a grant's freshness
  // window still knows what it already ran.
  const spentGrants = new SpentGrants(paths.spentGrants);
  spentGrants.load(Date.now());
  await spend.load(Date.now());
  return { loaded, configured, ingress, budgets, spend, spentGrants };
}

/**
 * The one useful thing to say to somebody who has just installed this and
 * typed the obvious command. `services` and `status` both say it, in the
 * same words, so a fresh machine cannot describe itself differently
 * depending on where you look.
 */
const NOT_SET_UP_HINT =
  "Run `byollm setup` to find what this computer already has.\n";

/**
 * Ask, on a real terminal.
 *
 * Refuses outright when stdin is not a TTY: widening who may use someone's
 * machine is not a thing to do on an implied yes from a script.
 */
async function confirmInteractively(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    process.stderr.write(
      "refusing to widen access without an interactive confirmation\n",
    );
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

/**
 * How this machine appears in the app's runner list.
 *
 * `BYOLLM_LABEL` overrides it, because "todd@Todds-MacBook-Pro" is more than
 * some people want to hand an app they are only trying out.
 */

/**
 * Wrap prose to a width a terminal will not re-wrap for us.
 *
 * Sentences assembled from a rule cannot be hard-wrapped where they are
 * written, and an unwrapped consent runs past 150 columns — where the terminal
 * breaks it mid-word and the reader skims. Consent that is not read is not
 * consent.
 */
function wrap(text: string, width = 68): string {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line === "") line = word;
    else if (`${line} ${word}`.length <= width) line = `${line} ${word}`;
    else {
      out.push(line);
      line = word;
    }
  }
  if (line !== "") out.push(line);
  return out.join("\n");
}

function hostLabel(): string {
  const override = process.env["BYOLLM_LABEL"];
  if (override !== undefined && override !== "") return override.slice(0, 120);
  try {
    return `${userInfo().username}@${hostname()}`.slice(0, 120);
  } catch {
    return hostname().slice(0, 120);
  }
}

/** The `byollm` executable. */
export async function main(argv: readonly string[]): Promise<ExitCode> {
  try {
    return await runCli(argv);
  } catch (error) {
    /**
     * A mistyped address is a usage error, and it is answered here rather
     * than at each command that takes one.
     *
     * Centrally on purpose. The per-command version of this is a list that
     * has to be extended every time a command learns to take an address, and
     * a list like that does not grow when the code does — which is the exact
     * shape of the check that failed to catch the stop-ship this refusal
     * exists because of. Every caller of `normalizeOrigin` lands here for
     * free, including ones written after this comment.
     */
    if (error instanceof UnusableOrigin) {
      process.stderr.write(
        `${
          error.input.trim() === ""
            ? "That is not a usable address"
            : `"${stripControlChars(error.input)}" is not a usable address`
        }: ${error.reason}.\n` +
          `Addresses look like https://app.example.com or localhost:8080.\n`,
      );
      return 2;
    }
    process.stderr.write(
      `${error instanceof ClientError || error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

/** Whether a path is there at all — the fallback leaves no other trace. */
async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}
