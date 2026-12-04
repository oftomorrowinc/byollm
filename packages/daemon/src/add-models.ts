import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BackendId, JobKind } from "@byollm/protocol";
import {
  DaemonConfig,
  migrateConfig,
  resolveConfig,
  writeConfig,
} from "./config.js";
import type { Face } from "./questions.js";
import {
  BOTH_KINDS,
  uniqueName,
  type ServiceBlock,
  type Verifier,
} from "./services-manage.js";

/**
 * `byollm services add-models` — #12050, rule 34, ruled on #10860 (points 3
 * and 4), #11094 (parts 2 A and 4 B, lines (d) and (f)) and #11174 (part 1 A,
 * line 7 i, line (c)).
 *
 * A person asks their device to add Claude's other models as services of
 * their own, so a site's levels have something to choose between. **Nothing
 * is added unless they ask**: the question comes first, before any call, and
 * a no leaves the config byte for byte as it was.
 *
 * ## The families are three, and Fable is not one of them
 *
 * #11094 part 2 A: *"In the first version Default never chooses Fable… A
 * person who wants Fable picks it under Advanced… and no Fable question is
 * asked."* So it is not in this list, and nothing here can make a Fable
 * service, ask about one, or spend a call on one. `byollm model <svc> fable`
 * is still how somebody who wants it gets it.
 *
 * ## A family is a plain name
 *
 * `opus`, `sonnet`, `haiku` — the CLI's own aliases for "the newest of this
 * family", which is #10860 point 3's "the name that follows the newest
 * version". A service on `opus[1m]` is the Opus family too: the square
 * brackets are a variant of the same name, not another model. A service on
 * a pinned id (`claude-opus-5`) is not, because it does not follow anything.
 */
export const CLAUDE_FAMILIES: readonly string[] = Object.freeze([
  "opus",
  "sonnet",
  "haiku",
]);

const CLAUDE: BackendId = "claude-cli";

/** `opus[1m]` → `opus`. A name with no brackets is itself. */
function plainName(model: string): string {
  return model.replace(/\[[^\]]*\]$/, "");
}

/** The families no Claude service on this device runs, in the list's order. */
export function missingFamilies(
  services: Record<string, ServiceBlock>,
): string[] {
  const have = new Set(
    Object.values(services)
      .filter((block) => block["type"] === CLAUDE)
      .map((block) =>
        typeof block["model"] === "string" ? plainName(block["model"]) : "",
      ),
  );
  return CLAUDE_FAMILIES.filter((family) => !have.has(family));
}

function hasClaude(services: Record<string, ServiceBlock>): boolean {
  return Object.values(services).some((block) => block["type"] === CLAUDE);
}

// ── the note of what was refused ─────────────────────────────────────────

/**
 * What the command checked and got no answer for — #11174 line (c).
 *
 * **Its own file, beside the config, never in it.** `config.json` is a locked
 * surface and `DaemonConfig` is `.strict()`: a key added there would make
 * every older daemon refuse the whole file (Owl, #73548 point 7). This file
 * is read by `byollm status` and by this command, and by nothing that starts
 * a daemon, so an older build that has never heard of it is unaffected.
 *
 * Keyed by backend, then model, so the OpenAI card can put Codex's beside
 * Claude's without a second format.
 */
export interface Refusals {
  readonly version: 1;
  readonly refused: Partial<
    Record<
      string,
      Record<string, { readonly at: string; readonly detail?: string }>
    >
  >;
}

export function refusalsPath(configPath: string): string {
  return join(dirname(configPath), "refused-models.json");
}

export async function readRefusals(configPath: string): Promise<Refusals> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(refusalsPath(configPath), "utf8"),
    );
    const refused =
      typeof parsed === "object" && parsed !== null
        ? (parsed as { refused?: unknown }).refused
        : undefined;
    if (typeof refused === "object" && refused !== null) {
      return { version: 1, refused };
    }
  } catch {
    /* Absent or unreadable is "nothing refused": the worst a lost note can do
       is let status name a model the person was already told about. */
  }
  return { version: 1, refused: {} };
}

async function writeRefusals(
  configPath: string,
  refusals: Refusals,
): Promise<void> {
  const path = refusalsPath(configPath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(refusals, null, 2)}\n`);
}

/**
 * What `byollm status` names as addable — #11094 part 4 B, #11174 line (c).
 *
 * The families this device lacks, leaving out any it was already refused.
 * Empty when the device has no Claude service at all: there is nothing to
 * add Claude's models beside, and `services manage` is where Claude is
 * turned on.
 */
export function addableClaudeModels(
  services: Record<string, ServiceBlock>,
  refusals: Refusals,
): string[] {
  if (!hasClaude(services)) return [];
  const refused = refusals.refused[CLAUDE] ?? {};
  return missingFamilies(services).filter((family) => !(family in refused));
}

// ── the question ─────────────────────────────────────────────────────────

const and = (items: readonly string[]): string =>
  items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1] ?? ""}`;

/**
 * The words a person reads before anything is spent on their plan — rule 45.
 *
 * What it adds, by model and by the service name it will have; that each is
 * checked with one real call, and the ruling's figure for it (#10860 point
 * 3); and what changes at byollm.cloud, in general and naming no site
 * (#11174 part 1 A — the decision's own example words, kept as given).
 */
function addModelsWords(
  adds: readonly { readonly model: string; readonly name: string }[],
): { readonly words: string; readonly mustShow: string } {
  const models = adds.map((a) => a.model);
  const one = adds.length === 1;
  return {
    words: `Add ${and(models)}?`,
    mustShow: [
      wrap(
        `This adds Claude's ${and(models)} to this device, as ` +
          `${one ? "a service" : "services"} of your own: ` +
          `${and(adds.map((a) => a.name))}.`,
      ),
      wrap(
        `${one ? "It is" : "Each is"} checked first with one real call on ` +
          `your Claude plan, about 6 seconds and half a cent` +
          `${one ? "" : " each"}. If you say no, nothing is checked.`,
      ),
      wrap(
        "Sites you left on Default at byollm.cloud may start using " +
          `${one ? "this model" : "these models"} for some of their work. ` +
          "Sites where you picked a model " +
          "yourself do not change. byollm.cloud shows what each site will use.",
      ),
    ].join("\n"),
  };
}

/** Two spaces in, and no line past 76 columns. */
function wrap(text: string): string {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line !== "" && line.length + 1 + word.length > 74) {
      lines.push(line);
      line = word;
    } else line = line === "" ? word : `${line} ${word}`;
  }
  lines.push(line);
  return lines.map((l) => `  ${l}\n`).join("");
}

const said = (answer: string): boolean =>
  /^y(es)?$/.test(answer.trim().toLowerCase());

// ── the command ──────────────────────────────────────────────────────────

export interface AddModelsResult {
  readonly code: 0 | 1;
  /** Service names written, in order. */
  readonly added: readonly string[];
  /** Models checked that did not answer. */
  readonly refused: readonly string[];
  /** Whether the question was asked and answered yes. */
  readonly asked: boolean;
}

/**
 * Ask, check, write.
 *
 * `restartNote` is false from setup, where no daemon is running yet and the
 * next step starts one; the command prints what `byollm model` prints.
 */
export async function addModels(input: {
  readonly configPath: string;
  readonly io: Face;
  readonly verifier: Verifier;
  readonly now?: () => Date;
  readonly restartNote?: boolean;
}): Promise<AddModelsResult> {
  const { io, configPath } = input;
  const none = (code: 0 | 1, asked = false): AddModelsResult => ({
    code,
    added: [],
    refused: [],
    asked,
  });

  const raw = await readFile(configPath, "utf8").catch(() => undefined);
  if (raw === undefined) {
    io.err(`No config at ${configPath}. Run \`byollm setup\` first.\n`);
    return none(1);
  }
  let config: Record<string, unknown>;
  let loaded: ReturnType<typeof resolveConfig>;
  try {
    config = JSON.parse(raw) as Record<string, unknown>;
    const parsed = DaemonConfig.safeParse(migrateConfig(config, configPath));
    if (!parsed.success) throw new Error(parsed.error.message);
    loaded = resolveConfig(parsed.data);
  } catch {
    io.err(
      `${configPath} is not a config this daemon can load, so nothing was\n` +
        "added. `byollm status` says what is wrong with it.\n",
    );
    return none(1);
  }
  const services = (config["services"] ?? {}) as Record<string, ServiceBlock>;

  if (!hasClaude(services)) {
    io.out(
      "\nThis device has no Claude service, so there is nothing to add Claude's\n" +
        "models beside. Turn Claude on first:\n" +
        "  byollm services manage\n",
    );
    return none(1);
  }

  const missing = missingFamilies(services);
  if (missing.length === 0) {
    io.out(
      `\nThis device already has Claude's ${and(CLAUDE_FAMILIES)}. Nothing to add.\n`,
    );
    return none(0);
  }

  const taken = new Set(Object.keys(services));
  const adds = missing.map((model) => {
    const name = uniqueName(`claude-${model}`, taken);
    taken.add(name);
    return { model, name };
  });

  if (!io.interactive) {
    io.err(
      "byollm services add-models asks before it spends anything on your plan,\n" +
        "and needs a terminal to ask in. Nothing was checked or added.\n",
    );
    return none(1);
  }

  const { words, mustShow } = addModelsWords(adds);
  const answer = await io.answer({
    id: "services.add-models",
    kind: "yes-no",
    words,
    mustShow,
    default: "no",
  });
  if (!said(answer)) {
    io.out("  Nothing was checked, and nothing was added.\n");
    return none(0);
  }

  const refusals = await readRefusals(configPath);
  const claudeRefused = new Map(Object.entries(refusals.refused[CLAUDE] ?? {}));
  const now = input.now ?? (() => new Date());
  const written: { model: string; name: string }[] = [];
  const refused: string[] = [];
  for (const add of adds) {
    io.out(`\n  Checking ${add.model} answers on your Claude plan…\n`);
    const proof = await input.verifier(CLAUDE, add.model);
    if (proof.answers === true) {
      written.push(add);
      // A model that answers now is not refused any more, whatever it was.
      claudeRefused.delete(add.model);
      io.out(`  ${add.model} answered — adding it as ${add.name}.\n`);
      continue;
    }
    refused.push(add.model);
    const first = proof.detail?.split("\n")[0]?.trim();
    claudeRefused.set(add.model, {
      at: now().toISOString(),
      ...(first === undefined || first === "" ? {} : { detail: first }),
    });
    /* "not checked", never "not on your plan" (#10860 point 3): a check that
       got no answer cannot tell an exhausted allowance from a plan that
       lacks the model, and the CLI's own line is the only cause we have. */
    io.out(
      `  ${add.model}: not checked — ` +
        `${first === undefined || first === "" ? "it did not answer." : first}\n` +
        `    Nothing was added for ${add.model}. Run \`byollm services add-models\`\n` +
        "    again later to try it again.\n",
    );
  }

  const changedNote =
    refused.length > 0 ||
    written.some((w) => refusals.refused[CLAUDE]?.[w.model] !== undefined);
  if (changedNote) {
    const others = Object.fromEntries(
      Object.entries(refusals.refused).filter(([id]) => id !== CLAUDE),
    );
    if (claudeRefused.size > 0) {
      others[CLAUDE] = Object.fromEntries(claudeRefused);
    }
    await writeRefusals(configPath, { version: 1, refused: others });
  }

  if (written.length === 0) {
    io.out(`\n  Nothing was added. ${configPath} is unchanged.\n`);
    return { code: 1, added: [], refused, asked: true };
  }

  /**
   * Jobs that name no service keep going where they went.
   *
   * With one service answering a kind, the daemon needs no `defaults`; with
   * three it withholds the kind until the owner says which wins. So where the
   * config said nothing, it now says what was already true — the `claude`
   * service that setup made stays where a job naming nothing goes.
   */
  const defaults = {
    ...((config["defaults"] ?? {}) as Partial<Record<JobKind, string>>),
  };
  let pinned = false;
  for (const kind of BOTH_KINDS) {
    if (defaults[kind] !== undefined) continue;
    const route = loaded.routes.find((r) => r.kind === kind && r.isDefault);
    if (route === undefined) continue;
    defaults[kind] = route.service;
    pinned = true;
  }

  const nextServices: Record<string, ServiceBlock> = { ...services };
  for (const add of written) {
    /* Nothing about sharing comes from the `claude` service: sharing is the
       person's decision for each service, and a new one starts private. */
    nextServices[add.name] = {
      type: CLAUDE,
      model: add.model,
      kinds: [...BOTH_KINDS],
      offer: "private",
    };
  }
  const next: Record<string, unknown> = {
    ...config,
    services: nextServices,
    ...(pinned ? { defaults } : {}),
  };
  const check = DaemonConfig.safeParse(migrateConfig(next, configPath));
  if (!check.success) {
    io.err(
      "byollm built a config this daemon would refuse, which is a bug:\n" +
        check.error.issues
          .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
          .join("\n") +
        `\n  Nothing was added. ${configPath} is unchanged.\n`,
    );
    return { code: 1, added: [], refused, asked: true };
  }
  await writeConfig(configPath, next);

  io.out(
    `\nWrote ${configPath}\n` +
      written
        .map((w) => `  ${w.name} — ${w.model}, your own jobs only\n`)
        .join("") +
      (pinned
        ? `  A job that names no service still goes to ${String(defaults["llm.generate"] ?? defaults["llm.chat"])}.\n`
        : ""),
  );
  if (input.restartNote !== false) {
    io.out(
      "\n  Restart the daemon to pick it up: `byollm start` if it runs in " +
        "the\n  background, or Ctrl-C and `byollm run` if it is in a " +
        "terminal.\n",
    );
  }
  return {
    code: 0,
    added: written.map((w) => w.name),
    refused,
    asked: true,
  };
}
