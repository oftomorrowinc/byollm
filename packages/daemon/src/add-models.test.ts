import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { BackendId } from "@byollm/protocol";
import {
  addableClaudeModels,
  addModels,
  CLAUDE_FAMILIES,
  missingFamilies,
  readRefusals,
  refusalsPath,
} from "./add-models.js";
import { runCli } from "./cli.js";
import { DaemonConfig, loadConfig } from "./config.js";
import type { DaemonPaths } from "./paths.js";
import {
  terminalFace,
  yesFace,
  type Face,
  type Question,
} from "./questions.js";
import type { Detected, Verifier } from "./services-manage.js";
import { runSetup } from "./setup.js";
import { asRecorded, removeTemp } from "./test-support.js";

/**
 * `byollm services add-models` — #12050, rule 34, ruled on #10860, #11094
 * and #11174.
 *
 * What is held here: nothing is checked before the yes; a no changes no
 * byte; the families are opus, sonnet and haiku and never Fable; a model that
 * does not answer is "not checked", is not written, and is noted beside the
 * config so status leaves it out; a second run tries only what is still
 * missing and clears the note for what answers; and setup asks the same one
 * question of a person at a terminal, and nothing of `--yes` or of no
 * terminal.
 */

const HERE = fileURLToPath(new URL("./__transcripts__/", import.meta.url));
const RECORD = process.env["BYOLLM_RECORD_TRANSCRIPTS"] === "1";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTemp(root);
});

async function device(
  services: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Promise<{ root: string; config: string }> {
  const root = await mkdtemp(join(tmpdir(), "byollm-add-models-"));
  roots.push(root);
  const config = join(root, "config.json");
  await writeFile(
    config,
    `${JSON.stringify({ version: 1, services, ...extra }, null, 2)}\n`,
  );
  return { root, config };
}

const claudeOn = (model: string): Record<string, unknown> => ({
  type: "claude-cli",
  model,
  kinds: ["llm.generate", "llm.chat"],
  offer: "private",
});

/** A person at a terminal: what was printed, and each answer echoed. */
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

/** Answers per model, and every call it was asked, in order. */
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

const LIMIT: Detected = {
  installed: true,
  answers: false,
  detail: "Claude usage limit reached. Your limit resets at 4pm.\nmore detail",
};

const NOW = (): Date => new Date("2026-12-04T15:01:00.000Z");

async function golden(name: string, root: string, body: string): Promise<void> {
  const text = asRecorded(body.split(root).join("<root>"), "<root>");
  const file = join(HERE, `${name}.txt`);
  if (RECORD) {
    await mkdir(HERE, { recursive: true });
    await writeFile(file, text);
    return;
  }
  expect(existsSync(file), `no golden for ${name}`).toBe(true);
  expect(text).toBe(await readFile(file, "utf8"));
}

describe("which models are missing", () => {
  it("the families are opus, sonnet and haiku, and never fable", () => {
    expect(CLAUDE_FAMILIES).toEqual(["opus", "sonnet", "haiku"]);
  });

  it("claude on opus is the Opus family; a suffix in brackets is the same family", () => {
    expect(missingFamilies({ claude: claudeOn("opus") })).toEqual([
      "sonnet",
      "haiku",
    ]);
    expect(missingFamilies({ claude: claudeOn("opus[1m]") })).toEqual([
      "sonnet",
      "haiku",
    ]);
    expect(missingFamilies({ claude: claudeOn("sonnet") })).toEqual([
      "opus",
      "haiku",
    ]);
    /* A Fable service is not a family, so it covers none of them. */
    expect(missingFamilies({ claude: claudeOn("fable") })).toEqual([
      "opus",
      "sonnet",
      "haiku",
    ]);
  });
});

describe("byollm services add-models", () => {
  it("with only claude on opus, the question names sonnet and haiku and nothing else", async () => {
    const d = await device({ claude: claudeOn("opus") });
    const io = person(["n"]);
    const { verifier, calls } = plan({});
    await addModels({ configPath: d.config, io: io.face, verifier });
    expect(io.asked).toHaveLength(1);
    const [q] = io.asked;
    expect(q?.id).toBe("services.add-models");
    expect(q?.default).toBe("no");
    expect(q?.words).toBe("Add sonnet and haiku?");
    /* Read as a sentence: the terminal wraps it. */
    const all = `${q?.words ?? ""}\n${q?.mustShow ?? ""}`.replace(/\s+/g, " ");
    expect(all).toContain("claude-sonnet and claude-haiku");
    expect(all).toContain(
      "Each is checked first with one real call on your Claude plan and will take about 6 seconds.",
    );
    /* A subscription is not billed by the call: no figure reads as a charge (#76154). */
    expect(all).not.toMatch(/cent|\$/);
    expect(all).toContain("Sites you left on Default at byollm.cloud");
    expect(all.toLowerCase()).not.toContain("fable");
    expect(all).not.toMatch(/\bopus\b/);
    expect(calls).toEqual([]);
  });

  it("no makes no call, and the config is byte for byte the same", async () => {
    const d = await device({ claude: claudeOn("opus") });
    const before = await readFile(d.config);
    const io = person(["n"]);
    const { verifier, calls } = plan({});
    const result = await addModels({
      configPath: d.config,
      io: io.face,
      verifier,
      now: NOW,
    });
    expect(calls).toEqual([]);
    expect(result.added).toEqual([]);
    expect(await readFile(d.config)).toEqual(before);
    /* The no is noted beside the config, so status stops naming them
       (#12052); nothing was refused, because nothing was checked. */
    expect(JSON.parse(await readFile(refusalsPath(d.config), "utf8"))).toEqual({
      version: 1,
      refused: {},
      declined: {
        "claude-cli": {
          sonnet: { at: "2026-12-04T15:01:00.000Z" },
          haiku: { at: "2026-12-04T15:01:00.000Z" },
        },
      },
    });
    expect(io.transcript()).toContain(
      "Nothing was checked, and nothing was added.",
    );
    /* And status, having been answered, names neither. */
    expect(
      addableClaudeModels(
        { claude: claudeOn("opus") },
        await readRefusals(d.config),
      ),
    ).toEqual([]);

    /* Asking again still offers both, and a yes takes the no back. */
    const again = person(["y"]);
    const second = plan({});
    await addModels({
      configPath: d.config,
      io: again.face,
      verifier: second.verifier,
      now: NOW,
    });
    expect(again.asked[0]?.words).toBe("Add sonnet and haiku?");
    expect(second.calls).toEqual(["claude-cli:sonnet", "claude-cli:haiku"]);
    expect((await readRefusals(d.config)).declined).toEqual({});
  });

  it("Enter is no", async () => {
    const d = await device({ claude: claudeOn("opus") });
    const before = await readFile(d.config);
    const { verifier, calls } = plan({});
    await addModels({ configPath: d.config, io: person([""]).face, verifier });
    expect(calls).toEqual([]);
    expect(await readFile(d.config)).toEqual(before);
  });

  it("yes, and both answer: two services, private, both kinds, nothing copied from claude", async () => {
    const d = await device({
      claude: { ...claudeOn("opus"), offer: "team" },
    });
    const io = person(["y"]);
    const { verifier, calls } = plan({});
    const result = await addModels({
      configPath: d.config,
      io: io.face,
      verifier,
    });
    expect(calls).toEqual(["claude-cli:sonnet", "claude-cli:haiku"]);
    expect(result.added).toEqual(["claude-sonnet", "claude-haiku"]);
    const written = JSON.parse(await readFile(d.config, "utf8")) as {
      services: Record<string, unknown>;
      defaults?: Record<string, string>;
    };
    expect(written.services["claude-sonnet"]).toEqual({
      type: "claude-cli",
      model: "sonnet",
      kinds: ["llm.generate", "llm.chat"],
      offer: "private",
    });
    expect(written.services["claude-haiku"]).toEqual({
      type: "claude-cli",
      model: "haiku",
      kinds: ["llm.generate", "llm.chat"],
      offer: "private",
    });
    /* claude is untouched, and still where a job naming nothing goes. */
    expect(written.services["claude"]).toEqual({
      ...claudeOn("opus"),
      offer: "team",
    });
    expect(written.defaults).toEqual({
      "llm.generate": "claude",
      "llm.chat": "claude",
    });
    const loaded = await loadConfig(d.config);
    expect(loaded.withheld).toEqual([]);
    expect(
      loaded.routes
        .filter((r) => r.isDefault)
        .map((r) => [r.kind, r.service, r.model]),
    ).toEqual([
      ["llm.generate", "claude", "opus"],
      ["llm.chat", "claude", "opus"],
    ]);
    expect(io.transcript()).toContain("Restart the daemon to pick it up");
  });

  it("one fails and one answers: one service, a 'not checked' line, and the refusal noted", async () => {
    const d = await device({ claude: claudeOn("opus") });
    const io = person(["y"]);
    const { verifier } = plan({ haiku: LIMIT });
    const result = await addModels({
      configPath: d.config,
      io: io.face,
      verifier,
      now: NOW,
    });
    expect(result.added).toEqual(["claude-sonnet"]);
    expect(result.refused).toEqual(["haiku"]);
    const written = JSON.parse(await readFile(d.config, "utf8")) as {
      services: Record<string, unknown>;
    };
    expect(Object.keys(written.services)).toEqual(["claude", "claude-sonnet"]);
    const said = io.transcript();
    expect(said).toContain(
      "haiku: not checked — Claude usage limit reached. Your limit resets at 4pm.\n",
    );
    expect(said).not.toContain("more detail");
    expect(said).toContain("Run `byollm services add-models`");
    expect(said.toLowerCase()).not.toMatch(/not (on|in|part of) your plan/);
    expect(await readRefusals(d.config)).toEqual({
      version: 1,
      refused: {
        "claude-cli": {
          haiku: {
            at: "2026-12-04T15:01:00.000Z",
            detail: "Claude usage limit reached. Your limit resets at 4pm.",
          },
        },
      },
      declined: {},
    });
    /* And status leaves it out. */
    expect(
      addableClaudeModels(
        written.services as never,
        await readRefusals(d.config),
      ),
    ).toEqual([]);
  });

  it("a second run tries only the one that failed, and clears its note when it answers", async () => {
    const d = await device({ claude: claudeOn("opus") });
    await addModels({
      configPath: d.config,
      io: person(["y"]).face,
      verifier: plan({ haiku: LIMIT }).verifier,
      now: NOW,
    });

    const again = person(["y"]);
    const { verifier, calls } = plan({});
    const result = await addModels({
      configPath: d.config,
      io: again.face,
      verifier,
    });
    expect(again.asked[0]?.words).toBe("Add haiku?");
    expect(again.asked[0]?.mustShow?.replace(/\s+/g, " ")).toContain(
      "It is checked first with one real call on your Claude plan and will take about 6 seconds.",
    );
    expect(calls).toEqual(["claude-cli:haiku"]);
    expect(result.added).toEqual(["claude-haiku"]);
    expect(await readRefusals(d.config)).toEqual({
      version: 1,
      refused: {},
      declined: {},
    });

    /* And a third has nothing to ask. */
    const third = person([]);
    const nothing = plan({});
    await addModels({
      configPath: d.config,
      io: third.face,
      verifier: nothing.verifier,
    });
    expect(third.asked).toEqual([]);
    expect(nothing.calls).toEqual([]);
    expect(third.transcript()).toContain("Nothing to add.");
  });

  it("a device whose claude runs sonnet is offered opus and haiku", async () => {
    const d = await device({ claude: claudeOn("sonnet") });
    const io = person(["y"]);
    const { verifier, calls } = plan({});
    const result = await addModels({
      configPath: d.config,
      io: io.face,
      verifier,
    });
    expect(io.asked[0]?.words).toBe("Add opus and haiku?");
    expect(calls).toEqual(["claude-cli:opus", "claude-cli:haiku"]);
    expect(result.added).toEqual(["claude-opus", "claude-haiku"]);
  });

  it("a name already taken gets a number, through uniqueName", async () => {
    const d = await device(
      {
        claude: claudeOn("opus"),
        "claude-sonnet": {
          type: "openai-http",
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "not-claude",
          kinds: ["llm.generate"],
          offer: "private",
        },
      },
      { defaults: { "llm.generate": "claude" } },
    );
    const result = await addModels({
      configPath: d.config,
      io: person(["y"]).face,
      verifier: plan({}).verifier,
    });
    expect(result.added).toEqual(["claude-sonnet-2", "claude-haiku"]);
    expect(
      DaemonConfig.safeParse(JSON.parse(await readFile(d.config, "utf8")))
        .success,
    ).toBe(true);
  });

  it("fable is in no question, no call and no service, whatever the device runs", async () => {
    for (const model of ["opus", "sonnet", "haiku", "fable"]) {
      const d = await device({ claude: claudeOn(model) });
      const io = person(["y"]);
      const { verifier, calls } = plan({});
      const result = await addModels({
        configPath: d.config,
        io: io.face,
        verifier,
      });
      expect(calls.some((c) => c.includes("fable"))).toBe(false);
      expect(result.added.some((name) => name.includes("fable"))).toBe(false);
      expect(
        io.asked.some((q) =>
          `${q.words} ${q.mustShow ?? ""}`.toLowerCase().includes("fable"),
        ),
      ).toBe(false);
    }
  });

  it("a device with no Claude service is told to turn it on, and asked nothing", async () => {
    const d = await device({
      local: {
        type: "openai-http",
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "qwen3:8b",
        kinds: ["llm.generate"],
        offer: "private",
      },
    });
    const io = person([]);
    const { verifier, calls } = plan({});
    const result = await addModels({
      configPath: d.config,
      io: io.face,
      verifier,
    });
    expect(result.code).toBe(1);
    expect(io.asked).toEqual([]);
    expect(calls).toEqual([]);
    expect(io.transcript()).toContain("byollm services manage");
  });

  it("with no terminal, the command asks nothing, calls nothing and changes nothing", async () => {
    const d = await device({ claude: claudeOn("opus") });
    const before = await readFile(d.config);
    let err = "";
    const code = await runCli(["services", "add-models"], {
      paths: { root: d.root, config: d.config } as DaemonPaths,
      io: {
        out: () => undefined,
        err: (text) => {
          err += text;
        },
      },
    });
    expect(code).toBe(1);
    expect(err).toContain("needs a terminal");
    expect(await readFile(d.config)).toEqual(before);
  });

  it("refuses arguments rather than ignoring them", async () => {
    const d = await device({ claude: claudeOn("opus") });
    let err = "";
    const code = await runCli(["services", "add-models", "--yes"], {
      paths: { root: d.root, config: d.config } as DaemonPaths,
      io: { out: () => undefined, err: (text) => (err += text) },
    });
    expect(code).toBe(2);
    expect(err).toContain("takes no arguments");
  });

  it("the transcript: yes, sonnet answers, haiku's allowance has run out; then again tomorrow", async () => {
    const d = await device({ claude: claudeOn("opus") });
    const first = person(["y"]);
    await addModels({
      configPath: d.config,
      io: first.face,
      verifier: plan({ haiku: LIMIT }).verifier,
      now: NOW,
    });
    const second = person(["y"]);
    await addModels({
      configPath: d.config,
      io: second.face,
      verifier: plan({}).verifier,
    });
    await golden(
      "add-models",
      d.root,
      "$ byollm services add-models\n" +
        first.transcript() +
        "\n$ byollm services add-models    (the next day)\n" +
        second.transcript() +
        "\n──── config.json ────\n" +
        (await readFile(d.config, "utf8")),
    );
  });
});

describe("setup asks the same one question, and only of a person", () => {
  const onlyClaude = (id: BackendId): Promise<boolean> =>
    Promise.resolve(id === "claude-cli");
  const nothingServing = (): Promise<never[]> => Promise.resolve([]);

  async function fresh(): Promise<DaemonPaths> {
    const root = await mkdtemp(join(tmpdir(), "byollm-add-models-setup-"));
    roots.push(root);
    return { root, config: join(root, "config.json") } as DaemonPaths;
  }

  it("a person who turns Claude on is asked, after the services are written", async () => {
    const p = await fresh();
    const io = person(["", "1", "", "y", "n"]);
    const { verifier, calls } = plan({});
    const result = await runSetup(
      p,
      io.face,
      onlyClaude,
      nothingServing,
      verifier,
    );
    expect(io.asked.map((q) => q.id)).toEqual([
      "setup.device-name",
      "services.pick",
      "services.pick",
      "services.add-models",
      "setup.connect",
    ]);
    expect(calls).toEqual([
      "claude-cli:opus",
      "claude-cli:sonnet",
      "claude-cli:haiku",
    ]);
    expect(result.services).toEqual([
      "claude",
      "claude-sonnet",
      "claude-haiku",
    ]);
    /* setup's own default stays opus, on claude. */
    const written = JSON.parse(await readFile(p.config, "utf8")) as {
      services: Record<string, { model: string }>;
    };
    expect(written.services["claude"]?.model).toBe("opus");
    /* No daemon runs yet in setup, so no restart line. */
    expect(io.transcript()).not.toContain("Restart the daemon");
  });

  it("--yes asks nothing about it and makes no call for it", async () => {
    const p = await fresh();
    let printed = "";
    const { verifier, calls } = plan({});
    const result = await runSetup(
      p,
      yesFace(
        { out: (t) => (printed += t), err: (t) => (printed += t) },
        {
          services: ["claude"],
        },
      ),
      onlyClaude,
      nothingServing,
      verifier,
      undefined,
      () => Promise.resolve(0),
    );
    expect(calls).toEqual(["claude-cli:opus"]);
    expect(result.services).toEqual(["claude"]);
    expect(printed).not.toContain("Claude's other models");
  });

  it("with no terminal setup asks nothing and makes no call", async () => {
    const p = await fresh();
    const { verifier, calls } = plan({});
    const io = person([]);
    const result = await runSetup(
      p,
      { ...io.face, interactive: false },
      onlyClaude,
      nothingServing,
      verifier,
    );
    expect(io.asked).toEqual([]);
    expect(calls).toEqual([]);
    expect(result.wrote).toBe(false);
  });
});
