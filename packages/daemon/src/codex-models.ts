import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { childEnv, resolveCliLaunch } from "./backends/claude-cli.js";
import {
  CodexCliBackend,
  parseCodexVersion,
  type Semver,
} from "./backends/codex-cli.js";

export { parseCodexVersion, type Semver };

/**
 * What the installed Codex says about itself — #12051, rule 34, ruled on
 * #10860 point 3, #11094 part 1 A and #11174 lines 7 ii and 7 iii.
 *
 * Two facts, and neither is a model call: the version `codex --version`
 * prints, and the list of models Codex itself keeps. Nothing here sends a
 * request of byollm's own, and nothing here keeps a list of OpenAI's ids:
 * the device offers what Codex lists, and the hub decides what a level
 * means (#11094 part 1 A).
 */

/**
 * The Codex floor — #11174 line 7 ii, ruled yes.
 *
 * 0.172.0 is the one version measured to work (CW, #71562): on Codex
 * 0.149.1 the same account, the same hour, was refused all four of the
 * hub's ids with words that read like a plan problem and were not one. The
 * one place this number lives.
 */
export const CODEX_FLOOR = "0.172.0";

/** #11174 line 7 iii, ruled yes, word for word. */
export const CODEX_TOO_OLD =
  "Your Codex is older than these models need. Update it with " +
  "`npm i -g @openai/codex`, then run this again.";

export function atLeastFloor(version: Semver): boolean {
  const floor = parseCodexVersion(CODEX_FLOOR);
  if (floor === undefined) throw new Error("CODEX_FLOOR does not parse");
  for (let i = 0; i < 3; i += 1) {
    const [have, need] = [version[i] ?? 0, floor[i] ?? 0];
    if (have !== need) return have > need;
  }
  return true;
}

/** What `codex --version` gave: not installed, unreadable, or a version. */
type CodexVersion =
  | { readonly kind: "absent"; readonly detail?: string | undefined }
  | { readonly kind: "unreadable"; readonly text: string }
  | { readonly kind: "read"; readonly text: string; readonly semver: Semver };

/** One model a person can be offered: Codex's id and Codex's name for it. */
export interface CodexModel {
  readonly slug: string;
  readonly displayName: string;
}

export type CodexList =
  | {
      readonly kind: "read";
      readonly from: "cache" | "bundled";
      readonly models: readonly CodexModel[];
    }
  | { readonly kind: "unreadable" };

/**
 * The models in one of Codex's catalogs that a person is meant to see.
 *
 * `visibility: "list"` only. `gpt-reserve` and `codex-auto-review` are
 * `hide` on Todd's Mac (#11172), and an unknown value is not a yes. The
 * order is the file's. `undefined` when the text is not a catalog at all —
 * which is not the same as a catalog with nothing listed in it.
 */
function listedModels(text: string): CodexModel[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  const models =
    typeof parsed === "object" && parsed !== null
      ? (parsed as { models?: unknown }).models
      : undefined;
  if (!Array.isArray(models)) return undefined;
  const out: CodexModel[] = [];
  const seen = new Set<string>();
  for (const model of models as unknown[]) {
    if (typeof model !== "object" || model === null) continue;
    const { slug, display_name, visibility } = model as Record<string, unknown>;
    if (visibility !== "list" || typeof slug !== "string" || slug === "") {
      continue;
    }
    if (seen.has(slug)) continue;
    seen.add(slug);
    out.push({
      slug,
      displayName:
        typeof display_name === "string" && display_name !== ""
          ? display_name
          : slug,
    });
  }
  return out;
}

/**
 * Codex's folder: `~/.codex`, from the home directory, on every system.
 *
 * The same place `cli-models.ts` already reads `models_cache.json` from for
 * the picker (B218). On Windows `homedir()` is `%USERPROFILE%`, so it is
 * `%USERPROFILE%\.codex`. Codex's own `CODEX_HOME` is not read, as it is not
 * read there: one rule for both readers.
 */
export function codexFolder(home: string = homedir()): string {
  return join(home, ".codex");
}

/**
 * Codex's cache file, read: its listed models, and the version of the Codex
 * that wrote it — #12052.
 *
 * `client_version` is Codex's own field (`"0.172.0"` in the fixture from
 * Todd's Mac, #11172). It is the one version `byollm status` can know
 * without running Codex, and it is the version that last wrote the list,
 * not necessarily the one installed now: a person who has just updated reads
 * the old one until Codex next runs and rewrites its cache.
 */
export interface CodexCache {
  readonly models: readonly CodexModel[];
  /** `undefined` when the file has no `client_version` that parses. */
  readonly version: Semver | undefined;
}

/** A cache file's text, or `undefined` when it is not a catalog at all. */
export function readCodexCache(text: string): CodexCache | undefined {
  const models = listedModels(text);
  if (models === undefined) return undefined;
  const written = (JSON.parse(text) as { client_version?: unknown })
    .client_version;
  return {
    models,
    version:
      typeof written === "string" ? parseCodexVersion(written) : undefined,
  };
}

/** The list Codex fetched and wrote itself, or `undefined`. */
async function cachedCodexList(
  folder: string = codexFolder(),
): Promise<CodexCache | undefined> {
  const text = await readFile(join(folder, "models_cache.json"), "utf8").catch(
    () => undefined,
  );
  return text === undefined ? undefined : readCodexCache(text);
}

/**
 * Where a list comes from: the cache file, then `codex debug models
 * --bundled`, then nothing. No shipped list and no guessed ids.
 */
export interface CodexSource {
  version(): Promise<CodexVersion>;
  /** The cache file only — what `byollm status` reads. Runs nothing. */
  cached(): Promise<CodexCache | undefined>;
  /** `codex debug models --bundled`'s stdout, or `undefined`. */
  bundled(): Promise<string | undefined>;
}

export async function readCodexList(source: CodexSource): Promise<CodexList> {
  const cached = await source.cached();
  if (cached !== undefined) {
    return { kind: "read", from: "cache", models: cached.models };
  }
  const text = await source.bundled();
  const bundled = text === undefined ? undefined : listedModels(text);
  return bundled === undefined
    ? { kind: "unreadable" }
    : { kind: "read", from: "bundled", models: bundled };
}

/**
 * The real one: this machine's Codex.
 *
 * `codex debug models --bundled` prints the catalog shipped inside the
 * binary. Measured on the machine that built #12051 (Codex 0.172.0,
 * 2026-12-04): exit 0, nothing on stderr, about 900 KB of JSON whose top
 * level is `{ "models": [...] }`, 14 models, 11 of them `list`. It printed
 * the same with `CODEX_HOME` pointing at an empty folder (no sign-in) and
 * every proxy variable pointing at a closed port; its help says it "skips
 * refresh". It is only run at or above the floor, where `debug models` is a
 * subcommand: an older Codex treats an unknown verb as a prompt for its
 * interactive session (cli-models.ts, 09-16), so stdin is closed and the
 * child is timed out either way.
 */
export function machineCodex(
  home: string = homedir(),
  /** Which executable — a stand-in under test, `codex` everywhere else. */
  binary = "codex",
): CodexSource {
  return {
    async version() {
      const health = await new CodexCliBackend(binary).health();
      if (!health.healthy) return { kind: "absent", detail: health.detail };
      const text = health.version?.text ?? "";
      const semver = health.version?.semver;
      return semver === undefined
        ? { kind: "unreadable", text }
        : { kind: "read", text, semver };
    },
    cached: () => cachedCodexList(codexFolder(home)),
    bundled: () =>
      new Promise((resolve) => {
        const launch = resolveCliLaunch(binary, "@openai/codex");
        const child = execFile(
          launch.command,
          [...launch.prefixArgs, "debug", "models", "--bundled"],
          { timeout: 30_000, env: childEnv(), maxBuffer: 32 * 1024 * 1024 },
          (error, stdout) => {
            resolve(error ? undefined : stdout);
          },
        );
        child.stdin?.end();
      }),
  };
}
