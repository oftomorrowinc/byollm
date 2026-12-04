import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BackendId, JobKind } from "@byollm/protocol";
import {
  DaemonConfig,
  migrateConfig,
  resolveConfig,
  writeConfig,
} from "./config.js";
import {
  atLeastFloor,
  CODEX_FLOOR,
  CODEX_TOO_OLD,
  readCodexList,
  type CodexCache,
  type CodexModel,
  type CodexSource,
  type Semver,
} from "./codex-models.js";
import type { Face } from "./questions.js";
import {
  BOTH_KINDS,
  serviceNameFor,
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
  return hasBackend(services, CLAUDE);
}

function hasBackend(
  services: Record<string, ServiceBlock>,
  id: BackendId,
): boolean {
  return Object.values(services).some((block) => block["type"] === id);
}

// ── OpenAI's, from Codex's own list ──────────────────────────────────────

const CODEX: BackendId = "codex-cli";

/**
 * The models in Codex's list that no Codex service on this device runs —
 * #12051, #11094 part 1 A.
 *
 * By id, exactly: a `codex-cli` service whose `model` is the slug counts,
 * so it is not made twice. No table of which ids matter: the device adds
 * what Codex lists, and the hub decides what a level means.
 */
function missingOpenAIModels(
  services: Record<string, ServiceBlock>,
  listed: readonly CodexModel[],
): CodexModel[] {
  const have = new Set(
    Object.values(services)
      .filter((block) => block["type"] === CODEX)
      .map((block) => block["model"]),
  );
  return listed.filter((model) => !have.has(model.slug));
}

/**
 * What `byollm status` names as addable from Codex's list — #11174 line (c).
 *
 * Empty with no Codex service, as Claude's is with no Claude service. A
 * model this device was already refused is left out until the command is
 * run again.
 */
export function addableOpenAIModels(
  services: Record<string, ServiceBlock>,
  refusals: Refusals,
  listed: readonly CodexModel[],
): CodexModel[] {
  if (!hasBackend(services, CODEX)) return [];
  return missingOpenAIModels(services, listed).filter(
    (model) => !answered(refusals, CODEX, model.slug),
  );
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
  /**
   * What the person was asked about and said no to — #12052.
   *
   * The same shape, by backend then model. `byollm status` leaves these out
   * as it leaves out what was refused, so a person who has answered is not
   * asked again on every status. The command itself reads neither: running
   * it is asking again, and it offers everything the device lacks. A model
   * Codex lists later was never answered, so status still names it.
   */
  readonly declined: Partial<
    Record<string, Record<string, { readonly at: string }>>
  >;
}

/** Already answered on this device: refused by the plan, or declined. */
function answered(refusals: Refusals, backend: string, model: string): boolean {
  return (
    model in (refusals.refused[backend] ?? {}) ||
    model in (refusals.declined[backend] ?? {})
  );
}

export function refusalsPath(configPath: string): string {
  return join(dirname(configPath), "refused-models.json");
}

export async function readRefusals(configPath: string): Promise<Refusals> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(refusalsPath(configPath), "utf8"),
    );
    const { refused, declined } =
      typeof parsed === "object" && parsed !== null
        ? (parsed as { refused?: unknown; declined?: unknown })
        : {};
    /* Each part is the shape the command writes, or empty: a hand-edited
       `declined` that is not an object does not cost the refusals. */
    const map = (value: unknown): Record<string, never> =>
      typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, never>)
        : {};
    return { version: 1, refused: map(refused), declined: map(declined) };
  } catch {
    /* Absent or unreadable is "nothing refused": the worst a lost note can do
       is let status name a model the person was already told about. */
  }
  return { version: 1, refused: {}, declined: {} };
}

async function writeRefusals(
  configPath: string,
  refusals: Refusals,
): Promise<void> {
  const path = refusalsPath(configPath);
  await mkdir(dirname(path), { recursive: true });
  /* `declined` only when there is one, so a note with none reads as it did
     under #12050 and #12051. */
  const body =
    Object.keys(refusals.declined).length === 0
      ? { version: refusals.version, refused: refusals.refused }
      : refusals;
  await writeFile(path, `${JSON.stringify(body, null, 2)}\n`);
}

/**
 * `declined` with `adds` put in (a no) or taken out (a yes), by backend.
 * Empty backends are dropped.
 */
function withDeclined(
  declined: Refusals["declined"],
  adds: readonly Add[],
  at: string | undefined,
): Refusals["declined"] {
  const next = new Map<string, Map<string, { at: string }>>();
  for (const [id, entries] of Object.entries(declined)) {
    next.set(id, new Map(Object.entries(entries ?? {})));
  }
  for (const add of adds) {
    const entries = next.get(add.backend) ?? new Map<string, { at: string }>();
    next.set(add.backend, entries);
    if (at === undefined) entries.delete(add.model);
    else entries.set(add.model, { at });
  }
  return Object.fromEntries(
    [...next]
      .filter(([, entries]) => entries.size > 0)
      .map(([id, entries]) => [id, Object.fromEntries(entries)]),
  );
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
  return missingFamilies(services).filter(
    (family) => !answered(refusals, CLAUDE, family),
  );
}

/** One model `byollm status` names as addable — `status --json`'s entry. */
export interface AddableModel {
  readonly provider: "anthropic" | "openai";
  /** Claude's family (`sonnet`), or Codex's slug (`gpt-6.2-sol`). */
  readonly model: string;
}

/**
 * Everything `byollm status` says about models to add — #12052, ruled on
 * #11094 part 4 B and line (e), and #11174 part 2 A and line (c).
 *
 * Reads only what it is given: the config's services, the note beside it,
 * and Codex's cache file as already read. Nothing here runs Codex or makes
 * a call, so plain `status` and `status --json` can both afford it.
 *
 * `codexBelowFloor` is the version in Codex's own cache file, below
 * {@link CODEX_FLOOR}, when its list has a model this device lacks and has
 * neither been refused nor declined: then no OpenAI model is named, because the command
 * would make no call for one, and status says to update Codex instead. A
 * cache with no version is not below the floor — the command reads the
 * installed version before any call, and stops there if it must.
 */
export function whatCanBeAdded(
  services: Record<string, ServiceBlock>,
  refusals: Refusals,
  codexCache: CodexCache | undefined,
): {
  readonly claude: readonly string[];
  readonly openai: readonly CodexModel[];
  readonly codexBelowFloor: Semver | undefined;
  readonly all: readonly AddableModel[];
} {
  const claude = addableClaudeModels(services, refusals);
  const version = codexCache?.version;
  // The slugs read at any version, so this is what is left to add whatever
  // Codex wrote the file. An old Codex with nothing left — every listed
  // model a service, or the rest refused or declined — says nothing, as a
  // new one would (Owl, #76493): below the floor the command stops before
  // its question, so the person could not say no to the update line.
  const missing =
    codexCache === undefined
      ? []
      : addableOpenAIModels(services, refusals, codexCache.models);
  const codexBelowFloor =
    missing.length > 0 && version !== undefined && !atLeastFloor(version)
      ? version
      : undefined;
  const openai = codexBelowFloor !== undefined ? [] : missing;
  return {
    claude,
    openai,
    codexBelowFloor,
    all: [
      ...claude.map((model) => ({ provider: "anthropic" as const, model })),
      ...openai.map((m) => ({ provider: "openai" as const, model: m.slug })),
    ],
  };
}

// ── the question ─────────────────────────────────────────────────────────

const and = (items: readonly string[]): string =>
  items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1] ?? ""}`;

/** One model the command would add, and how it is spoken of. */
interface Add {
  readonly backend: BackendId;
  /** What goes in the config's `model`. */
  readonly model: string;
  /** What a person reads: Claude's family, or Codex's `display_name`. */
  readonly label: string;
  /** The service name it will have. */
  readonly name: string;
}

const PLAN: Partial<Record<BackendId, string>> = {
  [CLAUDE]: "Claude",
  [CODEX]: "ChatGPT",
};

/**
 * The words a person reads before anything is spent on their plan — rule 45.
 *
 * Claude's paragraph is #12050's, unchanged. OpenAI's says how many models
 * it will check and that each is one real call on the ChatGPT plan
 * (#12051 point 6), and names each by Codex's own name and the service it
 * would become. No time is given for Codex: none was measured. With both,
 * it is one question (#12051 point 6), and the Default paragraph — #11174
 * part 1 A's words — comes once, last.
 */
function addModelsWords(adds: readonly Add[]): {
  readonly title: string;
  readonly words: string;
  readonly mustShow: string;
} {
  const claude = adds.filter((a) => a.backend === CLAUDE);
  const openai = adds.filter((a) => a.backend === CODEX);
  const paragraphs: string[] = [];
  if (claude.length > 0) {
    const one = claude.length === 1;
    paragraphs.push(
      wrap(
        `This adds Claude's ${and(claude.map((a) => a.model))} to this device, as ` +
          `${one ? "a service" : "services"} of your own: ` +
          `${and(claude.map((a) => a.name))}.`,
      ),
      wrap(
        `${one ? "It is" : "Each is"} checked first with one real call on ` +
          "your Claude plan and will take about 6 seconds.",
      ),
    );
  }
  if (openai.length > 0) {
    const one = openai.length === 1;
    paragraphs.push(
      wrap(
        `${claude.length > 0 ? "It also adds" : "This adds"} ` +
          `${one ? "one" : String(openai.length)} of OpenAI's models from ` +
          `Codex's list to this device, as ${one ? "a service" : "services"} ` +
          "of your own:",
      ) +
        openai
          .map((a) =>
            a.label === a.name
              ? `    ${a.name}\n`
              : `    ${a.label}, as ${a.name}\n`,
          )
          .join(""),
      wrap(
        one
          ? "It checks that model first, with one real call on your ChatGPT plan."
          : `It checks those ${String(openai.length)} models first, each with ` +
              "one real call on your ChatGPT plan.",
      ),
    );
  }
  const one = adds.length === 1;
  paragraphs.push(
    wrap(
      "Sites you left on Default at byollm.cloud may start using " +
        `${one ? "this model" : "these models"} for some of their work. ` +
        "Sites where you picked a model " +
        "yourself do not change. byollm.cloud shows what each site will use.",
    ),
  );
  return {
    title:
      openai.length === 0
        ? "Claude's other models"
        : claude.length === 0
          ? "OpenAI's models in Codex's list"
          : "More models",
    words:
      adds.length <= 3
        ? `Add ${and(adds.map((a) => a.label))}?`
        : `Add these ${String(adds.length)} models?`,
    mustShow: paragraphs.join("\n"),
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

// ── what Codex allows ────────────────────────────────────────────────────

/**
 * OpenAI's models this device could add, or why none can be — #12051.
 *
 * Runs `codex --version` and reads Codex's list (its cache file, then
 * `codex debug models --bundled`). Neither is a model call, and neither is a
 * request of byollm's own. Below the floor the list is not even read.
 */
async function openAIAdds(
  codex: CodexSource,
  services: Record<string, ServiceBlock>,
): Promise<
  | { readonly kind: "list"; readonly models: readonly CodexModel[] }
  | { readonly kind: "stopped"; readonly why: string }
> {
  const version = await codex.version();
  if (version.kind === "absent") {
    return {
      kind: "stopped",
      why:
        "Codex did not run, so no OpenAI model was checked." +
        (version.detail === undefined ? "" : `\n${version.detail}`),
    };
  }
  if (version.kind === "unreadable") {
    /* As before #12051, and saying so: with no version there is no floor to
       hold it to, and a call below the floor is refused in words that read
       like a plan problem (#71566). So none is made. */
    return {
      kind: "stopped",
      why:
        `Could not read Codex's version from "${version.text}", so no ` +
        `OpenAI model was checked. These models need Codex ${CODEX_FLOOR} ` +
        "or later.",
    };
  }
  if (!atLeastFloor(version.semver)) {
    return { kind: "stopped", why: CODEX_TOO_OLD };
  }
  const list = await readCodexList(codex);
  if (list.kind === "unreadable") {
    return {
      kind: "stopped",
      why: "Could not read Codex's list of models, so nothing was added for OpenAI.",
    };
  }
  return { kind: "list", models: missingOpenAIModels(services, list.models) };
}

/** A note, wrapped as the question is, line by line. */
function say(text: string): string {
  return text
    .split("\n")
    .map((line) => wrap(line))
    .join("");
}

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
 *
 * `codex` is where OpenAI's models come from (#12051). Without it, as from
 * setup, the command is #12050's: Claude's families only.
 */
export async function addModels(input: {
  readonly configPath: string;
  readonly io: Face;
  readonly verifier: Verifier;
  readonly codex?: CodexSource;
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
  const withCodex =
    input.codex !== undefined && hasBackend(services, CODEX)
      ? input.codex
      : undefined;

  if (!hasClaude(services) && withCodex === undefined) {
    io.out(
      input.codex === undefined
        ? "\nThis device has no Claude service, so there is nothing to add Claude's\n" +
            "models beside. Turn Claude on first:\n" +
            "  byollm services manage\n"
        : "\nThis device has no Claude or Codex service, so there is nothing to add\n" +
            "their models beside. Turn one on first:\n" +
            "  byollm services manage\n",
    );
    return none(1);
  }

  const taken = new Set(Object.keys(services));
  const adds: Add[] = [];
  const notes: string[] = [];
  /** Something stood in the way of a list, so "nothing to add" is not true. */
  let stopped = false;

  if (hasClaude(services)) {
    const missing = missingFamilies(services);
    if (missing.length === 0) {
      notes.push(`This device already has Claude's ${and(CLAUDE_FAMILIES)}.`);
    }
    for (const model of missing) {
      const name = uniqueName(`claude-${model}`, taken);
      taken.add(name);
      adds.push({ backend: CLAUDE, model, label: model, name });
    }
  }

  if (withCodex !== undefined) {
    const openai = await openAIAdds(withCodex, services);
    if (openai.kind === "stopped") {
      stopped = true;
      notes.push(openai.why);
    } else if (openai.models.length === 0) {
      notes.push("This device already has every model in Codex's list.");
    } else {
      for (const model of openai.models) {
        const name = uniqueName(serviceNameFor(model.slug), taken);
        taken.add(name);
        adds.push({
          backend: CODEX,
          model: model.slug,
          label: model.displayName,
          name,
        });
      }
    }
  }

  if (adds.length === 0) {
    if (withCodex === undefined) {
      /* #12050's words, kept: Claude alone, all three there. */
      io.out(`\n${notes.join(" ")} Nothing to add.\n`);
    } else {
      io.out(`\n${notes.map(say).join("\n")}\n  Nothing was added.\n`);
    }
    return none(stopped ? 1 : 0);
  }
  if (withCodex !== undefined && notes.length > 0) {
    io.out(`\n${notes.map(say).join("\n")}`);
  }

  if (!io.interactive) {
    io.err(
      "byollm services add-models asks before it spends anything on your plan,\n" +
        "and needs a terminal to ask in. Nothing was checked or added.\n",
    );
    return none(1);
  }

  const { title, words, mustShow } = addModelsWords(adds);
  const answer = await io.answer({
    id: "services.add-models",
    kind: "yes-no",
    title,
    words,
    mustShow,
    default: "no",
  });
  const now = input.now ?? (() => new Date());
  if (!said(answer)) {
    /* A no is noted, so `byollm status` stops naming these (#12052). The
       config is untouched; the note beside it is the only write. */
    const refusals = await readRefusals(configPath);
    await writeRefusals(configPath, {
      ...refusals,
      declined: withDeclined(refusals.declined, adds, now().toISOString()),
    });
    /* The words are #12050's, unchanged: setup asks this same question, and
       its transcript is a ruled golden (setup-transcript.test.ts). */
    io.out("  Nothing was checked, and nothing was added.\n");
    return none(0);
  }

  const refusals = await readRefusals(configPath);
  /* A yes takes back an earlier no, whatever the checks find. */
  const declined = withDeclined(refusals.declined, adds, undefined);
  const notesBy = new Map<string, Map<string, { at: string; detail?: string }>>(
    [CLAUDE, CODEX].map((id) => [
      id,
      new Map(Object.entries(refusals.refused[id] ?? {})),
    ]),
  );
  const written: Add[] = [];
  const refused: string[] = [];
  let changedNote =
    JSON.stringify(declined) !== JSON.stringify(refusals.declined);
  for (const add of adds) {
    const plan = PLAN[add.backend] ?? add.backend;
    const noted = notesBy.get(add.backend) ?? new Map();
    io.out(`\n  Checking ${add.label} answers on your ${plan} plan…\n`);
    const proof = await input.verifier(add.backend, add.model);
    if (proof.answers === true) {
      written.push(add);
      // A model that answers now is not refused any more, whatever it was.
      if (noted.delete(add.model)) changedNote = true;
      io.out(`  ${add.label} answered — adding it as ${add.name}.\n`);
      continue;
    }
    refused.push(add.model);
    changedNote = true;
    const first = proof.detail?.split("\n")[0]?.trim();
    noted.set(add.model, {
      at: now().toISOString(),
      ...(first === undefined || first === "" ? {} : { detail: first }),
    });
    /* "not checked", never "not on your plan" (#10860 point 3): a check that
       got no answer cannot tell an exhausted allowance from a plan that
       lacks the model, and the CLI's own line is the only cause we have.
       Codex's `model_not_in_accessible_catalog` is no exception: Codex
       0.149.1 said it of four ids the same plan answered for on 0.172.0
       (#71566), so it is read as the CLI's words, not as the plan's. */
    io.out(
      `  ${add.label}: not checked — ` +
        `${first === undefined || first === "" ? "it did not answer." : first}\n` +
        `    Nothing was added for ${add.label}. Run \`byollm services add-models\`\n` +
        "    again later to try it again.\n",
    );
  }

  if (changedNote) {
    const next: Record<
      string,
      Record<string, { at: string; detail?: string }>
    > = {};
    for (const [id, entries] of Object.entries(refusals.refused)) {
      if (!notesBy.has(id) && entries !== undefined) next[id] = entries;
    }
    for (const [id, entries] of notesBy) {
      if (entries.size > 0) next[id] = Object.fromEntries(entries);
    }
    await writeRefusals(configPath, { version: 1, refused: next, declined });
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
    /* Nothing about sharing comes from the existing service: sharing is the
       person's decision for each service, and a new one starts private. */
    nextServices[add.name] = {
      type: add.backend,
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
