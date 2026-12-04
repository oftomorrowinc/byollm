import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackendId } from "@byollm/protocol";
import { runCli, type StatusJson } from "./cli.js";
import { codexFolder, machineCodex } from "./codex-models.js";
import { daemonPaths, type DaemonPaths } from "./paths.js";
import { noSupervisor, removeTemp } from "./test-support.js";

/**
 * Every way this process could start another. `byollm status` may start none
 * of them: no Codex, no Claude, nothing that could reach a model (#12052).
 */
const spawned = vi.hoisted(() => [] as string[]);
vi.mock("node:child_process", async (importOriginal) => {
  /* Typed loosely on purpose: the shell-invoking names are banned from
     imports (byollm_004 §2), and they are exactly the ones watched here. */
  const real = await importOriginal<Record<string, unknown>>();
  const watched: Record<string, unknown> = { ...real };
  for (const name of [
    "spawn",
    "spawnSync",
    "exec",
    "execSync",
    "execFile",
    "execFileSync",
    "fork",
  ]) {
    const fn = real[name] as (...args: unknown[]) => unknown;
    watched[name] = (...args: unknown[]) => {
      spawned.push(`${name} ${String(args[0])}`);
      return fn(...args);
    };
  }
  return watched;
});

/**
 * `byollm status` says which models can be added — #12052, rule 34, ruled on
 * #11094 (part 4 B, line (e)) and #11174 (part 2 A, line (c)).
 *
 * Claude's against opus, sonnet and haiku; OpenAI's against the installed
 * Codex's own list, read from its cache file. A model already refused, or
 * already declined, is not named. Below Codex's floor no OpenAI model is
 * named and the line says to update Codex. `--json` carries the same list in
 * `addableModels`. Nothing here runs a process: the real `machineCodex` is
 * pointed at a temporary home and every `child_process` entry is watched.
 */

/**
 * A spawn that could reach a model: anything but the two reads of this
 * machine's memory that `status` has always made on macOS (memory.ts,
 * `vm_stat` and `sysctl vm.swapusage`). Named by what is allowed, so a new
 * spawn of any kind fails here until somebody says what it is.
 */
const MEMORY_READS = new Set(["execFile vm_stat", "execFile sysctl"]);
const mayReachAModel = (call: string): boolean => !MEMORY_READS.has(call);

const HERE = fileURLToPath(new URL("./", import.meta.url));
const FIXTURE = join(HERE, "__codex__", "models_cache.json");

let home: string;
let paths: DaemonPaths;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "byollm-status-add-"));
  paths = daemonPaths(join(home, ".byollm"));
  await mkdir(paths.root, { recursive: true });
  spawned.length = 0;
});
afterEach(() => removeTemp(home));

const on = (type: BackendId, model: string): Record<string, unknown> => ({
  type,
  model,
  kinds: ["llm.generate", "llm.chat"],
  offer: "private",
});

async function device(services: Record<string, unknown>): Promise<void> {
  await writeFile(paths.config, JSON.stringify({ version: 1, services }));
}

/** Codex's own cache file, as Codex `version` wrote it, in the temp home. */
async function codexCache(version = "0.172.0"): Promise<void> {
  const cache = JSON.parse(await readFile(FIXTURE, "utf8")) as Record<
    string,
    unknown
  >;
  await mkdir(codexFolder(home), { recursive: true });
  await writeFile(
    join(codexFolder(home), "models_cache.json"),
    JSON.stringify({ ...cache, client_version: version }),
  );
}

async function note(body: object): Promise<void> {
  await writeFile(
    join(paths.root, "refused-models.json"),
    JSON.stringify({ version: 1, ...body }),
  );
}

async function status(): Promise<{ code: number; out: string }> {
  let out = "";
  const code = await runCli(["status"], {
    paths,
    io: { out: (t) => (out += t), err: () => undefined },
    codex: machineCodex(home, join(home, "no-such-codex")),
    service: { ...noSupervisor(), home },
  });
  return { code, out };
}

async function addable(): Promise<StatusJson["addableModels"]> {
  let out = "";
  const code = await runCli(["status", "--json"], {
    paths,
    io: { out: (t) => (out += t), err: () => undefined },
    codex: machineCodex(home, join(home, "no-such-codex")),
    service: { ...noSupervisor(), home },
  });
  expect(code).toBe(0);
  return (JSON.parse(out) as StatusJson).addableModels;
}

const COMMAND =
  "      byollm services add-models    asks before it checks anything\n";

describe("Claude's: against opus, sonnet and haiku", () => {
  it("only claude on opus: names sonnet and haiku, and the command", async () => {
    await device({ claude: on("claude-cli", "opus") });
    const { code, out } = await status();
    expect(code).toBe(0);
    expect(out).toContain(
      "  + Claude's sonnet, haiku can be added as services of your own\n" +
        COMMAND,
    );
    expect(out.toLowerCase()).not.toContain("fable");
    expect(await addable()).toEqual([
      { provider: "anthropic", model: "sonnet" },
      { provider: "anthropic", model: "haiku" },
    ]);
  });

  it("all three: says nothing new, and the list is empty", async () => {
    await device({
      claude: on("claude-cli", "opus[1m]"),
      "claude-sonnet": on("claude-cli", "sonnet"),
      "claude-haiku": on("claude-cli", "haiku"),
    });
    const { out } = await status();
    expect(out).not.toContain("  + ");
    expect(out).not.toContain("add-models");
    expect(await addable()).toEqual([]);
  });

  it("a refused haiku is not named, and sonnet still is", async () => {
    await device({ claude: on("claude-cli", "opus") });
    await note({ refused: { "claude-cli": { haiku: { at: "x" } } } });
    const { out } = await status();
    expect(out).toContain(
      "  + Claude's sonnet can be added as services of your own\n" + COMMAND,
    );
    expect(out).not.toContain("haiku");
    expect(await addable()).toEqual([
      { provider: "anthropic", model: "sonnet" },
    ]);
  });

  it("Lis said no to sonnet and haiku: neither is named again", async () => {
    await device({ claude: on("claude-cli", "opus") });
    await note({
      refused: {},
      declined: { "claude-cli": { sonnet: { at: "x" }, haiku: { at: "x" } } },
    });
    const { out } = await status();
    expect(out).not.toContain("  + ");
    expect(out).not.toContain("add-models");
    expect(await addable()).toEqual([]);
  });

  it("no Claude service: no Claude model is named", async () => {
    await device({ local: on("openai-http", "qwen") });
    expect((await status()).out).not.toContain("Claude's");
    expect(await addable()).toEqual([]);
  });
});

describe("OpenAI's: against Codex's own list, from its cache file", () => {
  it("a `list` model with no service is named, and a `hide` one is not", async () => {
    await device({ codex: on("codex-cli", "gpt-6.2-sol") });
    await codexCache();
    const { out } = await status();
    expect(out).toContain(
      "  + 2 of OpenAI's models in Codex's list can be added as services of your own:\n" +
        "      gpt-6.2-astra, gpt-5.6-terra\n" +
        COMMAND,
    );
    expect(out).not.toContain("gpt-reserve");
    expect(out).not.toContain("codex-auto-review");
    expect(await addable()).toEqual([
      { provider: "openai", model: "gpt-6.2-astra" },
      { provider: "openai", model: "gpt-5.6-terra" },
    ]);
  });

  it("a refused Codex model is not named; one declined is not either", async () => {
    await device({ codex: on("codex-cli", "gpt-6.2-sol") });
    await codexCache();
    await note({ refused: { "codex-cli": { "gpt-6.2-astra": { at: "x" } } } });
    expect((await status()).out).not.toContain("gpt-6.2-astra");
    expect(await addable()).toEqual([
      { provider: "openai", model: "gpt-5.6-terra" },
    ]);

    await note({
      refused: { "codex-cli": { "gpt-6.2-astra": { at: "x" } } },
      declined: { "codex-cli": { "gpt-5.6-terra": { at: "x" } } },
    });
    const { out } = await status();
    expect(out).not.toContain("OpenAI's");
    expect(await addable()).toEqual([]);
  });

  it("a model Codex lists later, that was never answered, is named", async () => {
    await device({ codex: on("codex-cli", "gpt-6.2-sol") });
    await note({
      refused: { "codex-cli": { "gpt-6.2-astra": { at: "x" } } },
      declined: { "codex-cli": { "gpt-5.6-terra": { at: "x" } } },
    });
    const cache = JSON.parse(await readFile(FIXTURE, "utf8")) as {
      models: unknown[];
    };
    await mkdir(codexFolder(home), { recursive: true });
    await writeFile(
      join(codexFolder(home), "models_cache.json"),
      JSON.stringify({
        ...cache,
        models: [
          ...cache.models,
          { slug: "gpt-7", display_name: "GPT-7", visibility: "list" },
        ],
      }),
    );
    expect((await status()).out).toContain(
      "  + 1 of OpenAI's models in Codex's list can be added as services of your own:\n" +
        "      gpt-7\n",
    );
    expect(await addable()).toEqual([{ provider: "openai", model: "gpt-7" }]);
  });

  it("Codex below the floor: says to update Codex and names no model", async () => {
    await device({ codex: on("codex-cli", "gpt-6.2-sol") });
    await codexCache("0.149.1");
    const { code, out } = await status();
    expect(code).toBe(0);
    expect(out).toContain(
      "  + OpenAI's models in Codex's list need Codex 0.172.0 or later; Codex 0.149.1 wrote it\n" +
        "      npm i -g @openai/codex    then byollm services add-models\n",
    );
    expect(out).not.toContain("gpt-6.2-astra");
    expect(out).not.toContain("gpt-5.6-terra");
    expect(await addable()).toEqual([]);
  });

  it("an old Codex with nothing missing says nothing", async () => {
    await device({
      sol: on("codex-cli", "gpt-6.2-sol"),
      astra: on("codex-cli", "gpt-6.2-astra"),
      terra: on("codex-cli", "gpt-5.6-terra"),
    });
    await codexCache("0.149.1");
    const { code, out } = await status();
    expect(code).toBe(0);
    expect(out).not.toContain("OpenAI's");
    expect(out).not.toContain("npm i -g @openai/codex");
    expect(out).not.toContain("add-models");
    expect(await addable()).toEqual([]);
  });

  it("an old Codex whose only missing model was declined says nothing", async () => {
    await device({
      sol: on("codex-cli", "gpt-6.2-sol"),
      terra: on("codex-cli", "gpt-5.6-terra"),
    });
    await codexCache("0.149.1");
    await note({ declined: { "codex-cli": { "gpt-6.2-astra": { at: "x" } } } });
    const { code, out } = await status();
    expect(code).toBe(0);
    expect(out).not.toContain("OpenAI's");
    expect(out).not.toContain("npm i -g @openai/codex");
    expect(out).not.toContain("add-models");
    expect(await addable()).toEqual([]);
  });

  it("a missing cache file names no OpenAI model and does not fail", async () => {
    await device({
      codex: on("codex-cli", "gpt-6.2-sol"),
      claude: on("claude-cli", "opus"),
    });
    const { code, out } = await status();
    expect(code).toBe(0);
    expect(out).not.toContain("OpenAI's");
    expect(await addable()).toEqual([
      { provider: "anthropic", model: "sonnet" },
      { provider: "anthropic", model: "haiku" },
    ]);
  });

  it("a cache file that is not a catalog names no OpenAI model and does not fail", async () => {
    await device({ codex: on("codex-cli", "gpt-6.2-sol") });
    await mkdir(codexFolder(home), { recursive: true });
    await writeFile(join(codexFolder(home), "models_cache.json"), "{ not json");
    const { code, out } = await status();
    expect(code).toBe(0);
    expect(out).not.toContain("OpenAI's");
    expect(await addable()).toEqual([]);
  });

  it("no Codex service: Codex's list is not named even when it is there", async () => {
    await device({ claude: on("claude-cli", "opus") });
    await codexCache();
    expect((await status()).out).not.toContain("OpenAI's");
    expect(
      (await addable()).filter((entry) => entry.provider === "openai"),
    ).toEqual([]);
  });
});

describe("status runs nothing", () => {
  it("the watch sees a spawn when there is one: `codex --version` is caught", async () => {
    /* Without this, an empty list below could mean the watch never saw
       anything — a mock that hooks nothing passes every case. */
    await machineCodex(home, join(home, "no-such-codex")).version();
    expect(spawned.filter(mayReachAModel)).not.toEqual([]);
  });

  it("neither status nor status --json starts a process, with both providers to name", async () => {
    await device({
      claude: on("claude-cli", "opus"),
      codex: on("codex-cli", "gpt-6.2-sol"),
    });
    await codexCache();
    const { out } = await status();
    const json = await addable();
    /* It did read both: the lines are there. */
    expect(out).toContain("Claude's sonnet, haiku");
    expect(out).toContain("gpt-6.2-astra, gpt-5.6-terra");
    expect(json).toHaveLength(4);
    expect(spawned.filter(mayReachAModel)).toEqual([]);
  });

  it("below the floor too: the version comes from the cache file, not from `codex --version`", async () => {
    await device({ codex: on("codex-cli", "gpt-6.2-sol") });
    await codexCache("0.149.1");
    expect((await status()).out).toContain("Codex 0.149.1 wrote it");
    expect(spawned.filter(mayReachAModel)).toEqual([]);
  });
});
