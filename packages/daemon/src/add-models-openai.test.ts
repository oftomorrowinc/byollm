import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { BackendId } from "@byollm/protocol";
import { addableOpenAIModels, addModels, readRefusals } from "./add-models.js";
import { CodexCliBackend } from "./backends/codex-cli.js";
import { runCli } from "./cli.js";
import {
  atLeastFloor,
  CODEX_FLOOR,
  CODEX_TOO_OLD,
  codexFolder,
  machineCodex,
  parseCodexVersion,
  readCodexCache,
  readCodexList,
  type CodexSource,
} from "./codex-models.js";
import { backendVerifier } from "./model.js";
import { daemonPaths } from "./paths.js";
import { terminalFace, type Face, type Question } from "./questions.js";
import type { Detected, Verifier } from "./services-manage.js";
import { asRecorded, noSupervisor, removeTemp } from "./test-support.js";

/**
 * `byollm services add-models`, OpenAI's half — #12051, rule 34, ruled on
 * #10860 point 3, #11094 part 1 A and #11174 lines 7 ii, 7 iii and (c).
 *
 * Held here: below Codex 0.172.0 no call is made and 7 iii's sentence is
 * printed; the version is read off real `--version` output, and one that
 * does not parse stops OpenAI's half and says so; only `list` models are
 * offered; with no cache file the bundled catalog is read, and with neither
 * nothing is added; one question for Claude's and OpenAI's together; a
 * model that does not answer — Codex 0.149.1's refusal included — is "not
 * checked" and noted; a second run checks only what is new and what was
 * refused; a Codex service already on an id is not doubled.
 */

const HERE = fileURLToPath(new URL("./", import.meta.url));
const CACHE = join(HERE, "__codex__", "models_cache.json");
const REFUSAL_0_149_1 =
  (await readFile(join(HERE, "__refusals__", "codex-cli-0.149.1.txt"), "utf8"))
    .split("\n")
    .find((line) => line.startsWith("ERROR: ")) ?? "";
const RECORD = process.env["BYOLLM_RECORD_TRANSCRIPTS"] === "1";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTemp(root);
});

async function temp(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "byollm-add-openai-"));
  roots.push(root);
  return root;
}

async function device(
  services: Record<string, unknown>,
): Promise<{ root: string; config: string }> {
  const root = await temp();
  const config = join(root, "config.json");
  await writeFile(
    config,
    `${JSON.stringify({ version: 1, services }, null, 2)}\n`,
  );
  return { root, config };
}

const on = (type: BackendId, model: string): Record<string, unknown> => ({
  type,
  model,
  kinds: ["llm.generate", "llm.chat"],
  offer: "private",
});

/** A Codex at a version, whose list is the fixture unless told otherwise. */
function codexAt(
  text: string,
  list: { cached?: string | undefined; bundled?: string | undefined } = {},
): CodexSource & { ran: string[] } {
  const ran: string[] = [];
  const cachedText = "cached" in list ? list.cached : undefined;
  return {
    ran,
    version: () => {
      ran.push("--version");
      const semver = parseCodexVersion(text);
      return Promise.resolve(
        semver === undefined
          ? { kind: "unreadable", text }
          : { kind: "read", text, semver },
      );
    },
    cached: async () => {
      ran.push("cached");
      const body =
        "cached" in list ? cachedText : await readFile(CACHE, "utf8");
      if (body === undefined) return undefined;
      return readCodexCache(body);
    },
    bundled: () => {
      ran.push("bundled");
      return Promise.resolve(list.bundled);
    },
  };
}

function person(answers: readonly string[]): {
  face: Face;
  transcript: () => string;
  asked: Question[];
} {
  const said: string[] = [];
  const queue = [...answers];
  const asked: Question[] = [];
  const terminal = terminalFace({
    interactive: true,
    out: (text) => said.push(text),
    err: (text) => said.push(`[err]${text}`),
    ask: (prompt) => {
      said.push(prompt);
      const answer = queue.shift();
      if (answer === undefined) {
        return Promise.reject(new Error("the script ran out of answers"));
      }
      said.push(`${answer}\n`);
      return Promise.resolve(answer);
    },
  });
  return {
    face: {
      ...terminal,
      answer: (question) => {
        asked.push(question);
        return terminal.answer(question);
      },
    },
    transcript: () => said.join(""),
    asked,
  };
}

function plan(answers: Record<string, Detected>): {
  verifier: Verifier;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    verifier: (id: BackendId, model: string) => {
      calls.push(`${id}:${model}`);
      return Promise.resolve(
        answers[model] ?? { installed: true, answers: true },
      );
    },
  };
}

const flat = (text: string): string => text.replace(/\s+/g, " ");
const NOW = (): Date => new Date("2026-12-04T16:00:00.000Z");

describe("the Codex version", () => {
  it("is read off what `codex --version` really prints", () => {
    /* 0.172.0 is this machine's, 2026-12-04; 0.149.1 is #71566's. */
    expect(parseCodexVersion("codex-cli 0.172.0\n")).toEqual([0, 172, 0]);
    expect(parseCodexVersion("codex-cli 0.149.1")).toEqual([0, 149, 1]);
    expect(parseCodexVersion("codex-cli 1.0.0-alpha.3")).toEqual([1, 0, 0]);
    expect(parseCodexVersion("codex-cli")).toBeUndefined();
    expect(parseCodexVersion("")).toBeUndefined();
  });

  it("the floor is 0.172.0, and only below it is too old", () => {
    expect(CODEX_FLOOR).toBe("0.172.0");
    expect(atLeastFloor([0, 172, 0])).toBe(true);
    expect(atLeastFloor([0, 173, 0])).toBe(true);
    expect(atLeastFloor([1, 0, 0])).toBe(true);
    expect(atLeastFloor([0, 171, 9])).toBe(false);
    expect(atLeastFloor([0, 149, 1])).toBe(false);
  });

  it("the adapter keeps it, parsed, and stays healthy when it cannot parse it", async () => {
    const root = await temp();
    for (const [printed, semver] of [
      ["codex-cli 0.149.1", [0, 149, 1]],
      ["codex-cli (dev build)", undefined],
    ] as const) {
      const binary = join(root, `codex-${String(semver?.[1])}.mjs`);
      await writeFile(
        binary,
        `#!/usr/bin/env node\nconsole.log(${JSON.stringify(printed)});\n`,
      );
      await chmod(binary, 0o755);
      const health = await new CodexCliBackend(binary).health();
      expect(health.healthy).toBe(true);
      expect(health.version?.text).toBe(printed);
      expect(health.version?.semver).toEqual(semver);
    }
  });
});

describe("Codex's list", () => {
  it("offers the `list` models and never the `hide` ones", async () => {
    const list = await readCodexList(codexAt("codex-cli 0.172.0"));
    expect(list).toEqual({
      kind: "read",
      from: "cache",
      models: [
        { slug: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
        { slug: "gpt-6.2-astra", displayName: "GPT-6.2-Astra" },
        { slug: "gpt-5.6-terra", displayName: "GPT-5.6-Terra" },
      ],
    });
  });

  it("with no cache file, the bundled catalog is read", async () => {
    const source = codexAt("codex-cli 0.172.0", {
      cached: undefined,
      bundled: JSON.stringify({
        models: [
          { slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list" },
          { slug: "gpt-daybreak-red-latest", visibility: "hide" },
        ],
      }),
    });
    expect(await readCodexList(source)).toEqual({
      kind: "read",
      from: "bundled",
      models: [{ slug: "gpt-5.5", displayName: "GPT-5.5" }],
    });
    expect(source.ran).toEqual(["cached", "bundled"]);
  });

  it("an unreadable cache file is not a list, and the bundled one is asked", async () => {
    const source = codexAt("codex-cli 0.172.0", {
      cached: "{ not json",
      bundled: undefined,
    });
    expect(await readCodexList(source)).toEqual({ kind: "unreadable" });
    expect(source.ran).toEqual(["cached", "bundled"]);
  });

  it("the real reader: ~/.codex/models_cache.json, then `codex debug models --bundled`", async () => {
    const home = await temp();
    const binary = join(home, "codex.mjs");
    await writeFile(
      binary,
      `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("codex-cli 0.172.0"); process.exit(0); }
if (process.argv.slice(2).join(" ") === "debug models --bundled") {
  console.log(JSON.stringify({ models: [{ slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list" }] }));
  process.exit(0);
}
process.exit(3);
`,
    );
    await chmod(binary, 0o755);
    const source = machineCodex(home, binary);
    expect(await source.version()).toEqual({
      kind: "read",
      text: "codex-cli 0.172.0",
      semver: [0, 172, 0],
    });
    expect(await readCodexList(source)).toMatchObject({ from: "bundled" });

    await mkdir(codexFolder(home), { recursive: true });
    await copyFile(CACHE, join(codexFolder(home), "models_cache.json"));
    expect(await readCodexList(source)).toMatchObject({
      from: "cache",
      models: [
        { slug: "gpt-6.2-sol" },
        { slug: "gpt-6.2-astra" },
        { slug: "gpt-5.6-terra" },
      ],
    });
  }, 30_000);
});

describe("byollm services add-models, for OpenAI", () => {
  it("below the floor: no call, no list read, and 7 iii's sentence", async () => {
    const d = await device({ codex: on("codex-cli", "gpt-5") });
    const before = await readFile(d.config);
    const io = person([]);
    const { verifier, calls } = plan({});
    const codex = codexAt("codex-cli 0.149.1");
    const result = await addModels({
      configPath: d.config,
      io: io.face,
      verifier,
      codex,
    });
    expect(calls).toEqual([]);
    expect(codex.ran).toEqual(["--version"]);
    expect(io.asked).toEqual([]);
    expect(result.code).toBe(1);
    expect(flat(io.transcript())).toContain(CODEX_TOO_OLD);
    expect(CODEX_TOO_OLD).toBe(
      "Your Codex is older than these models need. Update it with `npm i -g @openai/codex`, then run this again.",
    );
    expect(await readFile(d.config)).toEqual(before);
  });

  it("below the floor, Claude's are still asked about, and no OpenAI model is", async () => {
    const d = await device({
      claude: on("claude-cli", "opus"),
      codex: on("codex-cli", "gpt-5"),
    });
    const io = person(["y"]);
    const { verifier, calls } = plan({});
    await addModels({
      configPath: d.config,
      io: io.face,
      verifier,
      codex: codexAt("codex-cli 0.171.0"),
    });
    expect(calls).toEqual(["claude-cli:sonnet", "claude-cli:haiku"]);
    expect(flat(io.transcript())).toContain(CODEX_TOO_OLD);
  });

  it("a version it cannot read: no call, and it says so", async () => {
    const d = await device({ codex: on("codex-cli", "gpt-5") });
    const io = person([]);
    const { verifier, calls } = plan({});
    const result = await addModels({
      configPath: d.config,
      io: io.face,
      verifier,
      codex: codexAt("codex-cli (dev build)"),
    });
    expect(calls).toEqual([]);
    expect(result.code).toBe(1);
    expect(flat(io.transcript())).toContain(
      `Could not read Codex's version from "codex-cli (dev build)", so no OpenAI model was checked.`,
    );
  });

  it("no list anywhere: nothing is added for OpenAI, and no id is guessed", async () => {
    const d = await device({ codex: on("codex-cli", "gpt-5") });
    const before = await readFile(d.config);
    const io = person([]);
    const { verifier, calls } = plan({});
    const result = await addModels({
      configPath: d.config,
      io: io.face,
      verifier,
      codex: codexAt("codex-cli 0.172.0", {
        cached: undefined,
        bundled: undefined,
      }),
    });
    expect(calls).toEqual([]);
    expect(result.code).toBe(1);
    expect(flat(io.transcript())).toContain(
      "Could not read Codex's list of models, so nothing was added for OpenAI.",
    );
    expect(await readFile(d.config)).toEqual(before);
  });

  it("one question for Claude's and OpenAI's, saying how many calls, before any call", async () => {
    const d = await device({
      claude: on("claude-cli", "opus"),
      codex: on("codex-cli", "gpt-5"),
    });
    const io = person(["n"]);
    const { verifier, calls } = plan({});
    await addModels({
      configPath: d.config,
      io: io.face,
      verifier,
      codex: codexAt("codex-cli 0.172.0"),
    });
    expect(io.asked).toHaveLength(1);
    const all = flat(
      `${io.asked[0]?.words ?? ""} ${io.asked[0]?.mustShow ?? ""}`,
    );
    expect(all).toContain("Add these 5 models?");
    expect(all).toContain("on your Claude plan");
    expect(all).toContain(
      "It checks those 3 models first, each with one real call on your ChatGPT plan.",
    );
    expect(all).toContain("GPT-6.2-Sol, as gpt-6.2-sol");
    expect(all).not.toContain("gpt-reserve");
    expect(all).not.toContain("not on your plan");
    expect(calls).toEqual([]);
  });

  it("yes: what answers is written, what does not is 'not checked' and noted — 0.149.1's refusal too", async () => {
    const d = await device({ codex: on("codex-cli", "gpt-5") });
    const io = person(["y"]);
    const { verifier, calls } = plan({
      "gpt-6.2-astra": {
        installed: true,
        answers: false,
        detail: `the codex CLI failed: ${REFUSAL_0_149_1}`,
      },
    });
    const result = await addModels({
      configPath: d.config,
      io: io.face,
      verifier,
      codex: codexAt("codex-cli 0.172.0"),
      now: NOW,
    });
    expect(calls).toEqual([
      "codex-cli:gpt-6.2-sol",
      "codex-cli:gpt-6.2-astra",
      "codex-cli:gpt-5.6-terra",
    ]);
    expect(result.added).toEqual(["gpt-6.2-sol", "gpt-5.6-terra"]);
    expect(result.refused).toEqual(["gpt-6.2-astra"]);
    const said = io.transcript();
    expect(said).toContain(
      "GPT-6.2-Astra: not checked — the codex CLI failed: ERROR:",
    );
    expect(said).toContain("model_not_in_accessible_catalog");
    expect(said.toLowerCase()).not.toContain("not on your plan");

    const written = JSON.parse(await readFile(d.config, "utf8")) as {
      services: Record<string, Record<string, unknown>>;
    };
    expect(written.services["gpt-6.2-sol"]).toEqual({
      type: "codex-cli",
      model: "gpt-6.2-sol",
      kinds: ["llm.generate", "llm.chat"],
      offer: "private",
    });
    expect(written.services["gpt-6.2-astra"]).toBeUndefined();

    const refusals = await readRefusals(d.config);
    expect(refusals.refused["codex-cli"]).toEqual({
      "gpt-6.2-astra": {
        at: "2026-12-04T16:00:00.000Z",
        detail: `the codex CLI failed: ${REFUSAL_0_149_1}`,
      },
    });
    /* Status leaves it out (line (c)). */
    expect(
      addableOpenAIModels(written.services, refusals, [
        { slug: "gpt-6.2-astra", displayName: "GPT-6.2-Astra" },
        { slug: "gpt-6.2-sol", displayName: "GPT-6.2-Sol" },
      ]),
    ).toEqual([]);
  });

  it("the 0.149.1 refusal through the real Codex backend, at the floor, is 'not checked'", async () => {
    const root = await temp();
    const binary = join(root, "codex.mjs");
    await writeFile(
      binary,
      `#!/usr/bin/env node
const argv = process.argv.slice(2);
if (argv.includes("--version")) { console.log("codex-cli 0.172.0"); process.exit(0); }
const model = argv[argv.indexOf("--model") + 1];
if (model === "gpt-6.2-astra") {
  console.log(JSON.stringify({ type: "error", message: ${JSON.stringify(REFUSAL_0_149_1)} }));
  process.exit(1);
}
for (const e of [{ type: "thread.started" }, { type: "turn.started" },
  { type: "item.completed", item: { type: "agent_message", text: "ok" } },
  { type: "turn.completed" }]) console.log(JSON.stringify(e));
`,
    );
    await chmod(binary, 0o755);
    const proves = backendVerifier(() => new CodexCliBackend(binary));
    const d = await device({ codex: on("codex-cli", "gpt-6.2-sol") });
    const io = person(["y"]);
    const result = await addModels({
      configPath: d.config,
      io: io.face,
      verifier: async (id, model) => ({
        installed: true,
        ...(await proves(id, model)),
      }),
      codex: codexAt("codex-cli 0.172.0"),
    });
    expect(result.refused).toEqual(["gpt-6.2-astra"]);
    expect(result.added).toEqual(["gpt-5.6-terra"]);
    expect(io.transcript()).toContain("GPT-6.2-Astra: not checked — ");
    expect(io.transcript()).toContain("is not supported when using Codex");
    expect(io.transcript().toLowerCase()).not.toContain("not on your plan");
  }, 30_000);

  it("a second run checks only what Codex newly lists and what was refused", async () => {
    const d = await device({ codex: on("codex-cli", "gpt-5") });
    await addModels({
      configPath: d.config,
      io: person(["y"]).face,
      verifier: plan({
        "gpt-6.2-astra": {
          installed: true,
          answers: false,
          detail: "usage limit",
        },
      }).verifier,
      codex: codexAt("codex-cli 0.172.0"),
      now: NOW,
    });
    const grown = JSON.parse(await readFile(CACHE, "utf8")) as {
      models: unknown[];
    };
    grown.models.push({
      slug: "gpt-7-nova",
      display_name: "GPT-7-Nova",
      visibility: "list",
    });
    const again = plan({});
    const io = person(["y"]);
    const result = await addModels({
      configPath: d.config,
      io: io.face,
      verifier: again.verifier,
      codex: codexAt("codex-cli 0.172.0", { cached: JSON.stringify(grown) }),
    });
    expect(again.calls).toEqual([
      "codex-cli:gpt-6.2-astra",
      "codex-cli:gpt-7-nova",
    ]);
    expect(result.added).toEqual(["gpt-6.2-astra", "gpt-7-nova"]);
    /* The note clears when the model answers. */
    expect((await readRefusals(d.config)).refused["codex-cli"]).toBeUndefined();
  });

  it("a Codex service already on an id is not doubled, and a taken name gets a number", async () => {
    const d = await device({
      codex: on("codex-cli", "gpt-5.6-terra"),
      "gpt-6.2-sol": on("claude-cli", "opus"),
      "claude-sonnet": on("claude-cli", "sonnet"),
      "claude-haiku": on("claude-cli", "haiku"),
    });
    const io = person(["y"]);
    const { verifier, calls } = plan({});
    const result = await addModels({
      configPath: d.config,
      io: io.face,
      verifier,
      codex: codexAt("codex-cli 0.172.0"),
    });
    expect(calls).toEqual(["codex-cli:gpt-6.2-sol", "codex-cli:gpt-6.2-astra"]);
    expect(result.added).toEqual(["gpt-6.2-sol-2", "gpt-6.2-astra"]);
  });

  it("with every model in Codex's list there already, nothing is asked", async () => {
    const d = await device({
      a: on("codex-cli", "gpt-6.2-sol"),
      b: on("codex-cli", "gpt-6.2-astra"),
      c: on("codex-cli", "gpt-5.6-terra"),
    });
    const io = person([]);
    const { verifier, calls } = plan({});
    const result = await addModels({
      configPath: d.config,
      io: io.face,
      verifier,
      codex: codexAt("codex-cli 0.172.0"),
    });
    expect(result.code).toBe(0);
    expect(io.asked).toEqual([]);
    expect(calls).toEqual([]);
    expect(io.transcript()).toContain("every model in Codex's list");
  });

  it("with no Codex service, Codex is not even asked its version", async () => {
    const d = await device({ claude: on("claude-cli", "opus") });
    const codex = codexAt("codex-cli 0.172.0");
    await addModels({
      configPath: d.config,
      io: person(["n"]).face,
      verifier: plan({}).verifier,
      codex,
    });
    expect(codex.ran).toEqual([]);
  });

  it("the transcript: Claude's and OpenAI's, one question, one refusal", async () => {
    const d = await device({
      claude: on("claude-cli", "opus"),
      codex: on("codex-cli", "gpt-5.6-terra"),
    });
    const io = person(["y"]);
    await addModels({
      configPath: d.config,
      io: io.face,
      verifier: plan({
        "gpt-6.2-astra": {
          installed: true,
          answers: false,
          detail: `the codex CLI failed: ${REFUSAL_0_149_1}`,
        },
      }).verifier,
      codex: codexAt("codex-cli 0.172.0"),
      now: NOW,
    });
    const body = asRecorded(
      `$ byollm services add-models\n${io.transcript()}\n──── config.json ────\n${await readFile(d.config, "utf8")}`
        .split(d.root)
        .join("<root>"),
      "<root>",
    );
    const file = join(HERE, "__transcripts__", "add-models-openai.txt");
    if (RECORD) {
      await writeFile(file, body);
      return;
    }
    expect(existsSync(file), "no golden for add-models-openai").toBe(true);
    expect(body).toBe(await readFile(file, "utf8"));
  });
});

describe("byollm status names what Codex lists and nothing it was refused", () => {
  it("reads the cache file only, and leaves out a refused model", async () => {
    const home = await temp();
    const paths = daemonPaths(join(home, ".byollm"));
    await mkdir(paths.root, { recursive: true });
    await writeFile(
      paths.config,
      JSON.stringify({
        version: 1,
        services: { codex: on("codex-cli", "gpt-6.2-sol") },
      }),
    );
    await writeFile(
      join(paths.root, "refused-models.json"),
      JSON.stringify({
        version: 1,
        refused: { "codex-cli": { "gpt-6.2-astra": { at: "x" } } },
      }),
    );
    const codex = codexAt("codex-cli 0.172.0");
    let out = "";
    const code = await runCli(["status"], {
      paths,
      io: { out: (t) => (out += t), err: () => undefined },
      codex,
      service: { ...noSupervisor(), home },
    });
    expect(code).toBe(0);
    expect(codex.ran).toEqual(["cached"]);
    expect(out).toContain(
      "  + 1 of OpenAI's models in Codex's list can be added as services of your own:\n" +
        "      gpt-5.6-terra\n",
    );
    expect(out).not.toContain("gpt-6.2-astra");
  });
});
