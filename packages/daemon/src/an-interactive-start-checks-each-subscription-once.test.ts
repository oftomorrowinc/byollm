import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeCliBackend } from "./backends/claude-cli.js";
import { runCli, type CliIo } from "./cli.js";
import { backendVerifier } from "./model.js";
import { daemonPaths, type DaemonPaths } from "./paths.js";
import { pairedForStart, removeTemp } from "./test-support.js";

/**
 * An interactive start checks each subscription once, and calls a failed
 * check signed out only when it is one — #12289, under #11174 part 5 B and
 * line 7 ix.
 *
 * The daemon's own start check has done this since #12049. The preflight a
 * person sees at the terminal did not: it asked every service, and called
 * any failure "signed out" with a browser login — so a retired model id on a
 * fine account read "signed out" above the daemon's "did not answer".
 *
 * Driven through `runCli` and the real Claude backend, against a stand-in
 * `claude` that prints what Claude Code 2.1.332 really printed when it
 * refused a model (`__refusals__/`). Every check call the stand-in receives
 * is logged; `--version` is not, because it reaches no vendor.
 */
const HERE = fileURLToPath(new URL("./__refusals__/", import.meta.url));
const recorded = (name: string): string =>
  readFileSync(join(HERE, name), "utf8");
const CLAUDE_STDOUT = recorded("claude-code-2.1.332.stdout.txt");
const CLAUDE_STDERR = recorded("claude-code-2.1.332.stderr.txt");

type How = "ok" | "refuse" | "signed-out";

let home: string;
let paths: DaemonPaths;
let err: string;
let asked: string[];
let logins: number;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "byollm-preflight-once-"));
  paths = daemonPaths(home);
  err = "";
  asked = [];
  logins = 0;
  await pairedForStart(paths.pairings);
});

afterEach(async () => {
  await removeTemp(home);
});

/** A stand-in `claude`: each model does what `plan.json` says. */
async function standIn(plan: Record<string, How>): Promise<{
  binary: string;
  calls: () => Promise<string[]>;
  plan: (next: Record<string, How>) => Promise<void>;
}> {
  const planPath = join(home, "plan.json");
  const logPath = join(home, "calls.log");
  await writeFile(planPath, JSON.stringify(plan));
  await writeFile(logPath, "");
  const binary = join(home, "fake-claude.mjs");
  await writeFile(
    binary,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const argv = process.argv;
if (argv.includes("--version")) {
  console.log("2.1.332 (Claude Code)");
  process.exit(0);
}
const model = argv[argv.indexOf("--model") + 1];
appendFileSync(${JSON.stringify(logPath)}, model + "\\n");
const how = JSON.parse(readFileSync(${JSON.stringify(planPath)}, "utf8"))[model] ?? "ok";
if (how === "ok") { process.stdout.write("ok\\n"); process.exit(0); }
if (how === "refuse") {
  process.stdout.write(${JSON.stringify(CLAUDE_STDOUT)});
  process.stderr.write(${JSON.stringify(CLAUDE_STDERR)});
  process.exit(1);
}
process.stdout.write("Not logged in \\u00b7 Please run /login\\n");
process.exit(1);
`,
    "utf8",
  );
  await chmod(binary, 0o755);
  return {
    binary,
    calls: async () =>
      (await readFile(logPath, "utf8")).split("\n").filter((l) => l !== ""),
    plan: (next) => writeFile(planPath, JSON.stringify(next)),
  };
}

/** Three Claude services: one subscription, three models. */
async function threeClaudes(): Promise<void> {
  await mkdir(paths.root, { recursive: true });
  const claude = (model: string) => ({
    model,
    kinds: ["llm.generate"],
    type: "claude-cli",
  });
  await writeFile(
    paths.config,
    JSON.stringify({
      services: {
        "claude-a": claude("a"),
        "claude-b": claude("b"),
        "claude-c": claude("c"),
      },
    }),
  );
}

const io = (): Partial<CliIo> => ({
  out: () => undefined,
  err: (text) => {
    err += text;
  },
  confirm: () => Promise.resolve(false),
});

const service = () => ({
  platform: "linux" as const,
  execPath: process.execPath,
  scriptPath: join(home, "byollm"),
  home,
  uid: 0,
  run: (command: readonly string[]) =>
    Promise.resolve({
      code: 0,
      output: command.includes("is-active") ? "active" : "",
    }),
  wait: () => Promise.resolve(),
});

async function start(
  binary: string,
  options: {
    interactive?: boolean;
    answer?: string;
    onLogin?: () => Promise<void>;
  } = {},
): Promise<number> {
  const verify = backendVerifier(() => new ClaudeCliBackend(binary));
  return runCli(["start"], {
    paths,
    io: io(),
    service: service(),
    interactive: options.interactive ?? true,
    platform: "linux",
    verify: (config) => verify(config.type, config.model),
    login: async () => {
      logins += 1;
      await options.onLogin?.();
      return true;
    },
    ask: (question) => {
      asked.push(question);
      return Promise.resolve(options.answer ?? "n");
    },
  });
}

describe("an interactive start, three Claude services", () => {
  it("makes one check call when the first answers, and says nothing", async () => {
    const claude = await standIn({ a: "ok", b: "ok", c: "ok" });
    await threeClaudes();
    expect(await start(claude.binary)).toBe(0);
    expect(await claude.calls()).toEqual(["a"]);
    expect(asked).toEqual([]);
    expect(err).not.toContain("needs sign-in");
    expect(err).not.toContain("did not answer");
  });

  it("signed out: one line, one prompt, no further call before the login", async () => {
    /* The red team's first half: Kevin declines. */
    const claude = await standIn({ a: "signed-out", b: "ok", c: "ok" });
    await threeClaudes();
    expect(await start(claude.binary, { answer: "n" })).toBe(0);
    expect(await claude.calls()).toEqual(["a"]);
    expect(asked).toEqual(["  Sign in to claude-a now? [Y/n] "]);
    expect(err.match(/needs sign-in/gu)).toHaveLength(1);
    expect(err).not.toContain("claude-b");
    expect(err).not.toContain("claude-c");
    expect(logins).toBe(0);
  });

  it("signed out, then signed in: one check again, and the others are trusted", async () => {
    /* The red team's second half: Kevin says yes and signs in. */
    const claude = await standIn({ a: "signed-out", b: "ok", c: "ok" });
    await threeClaudes();
    await start(claude.binary, {
      answer: "y",
      onLogin: () => claude.plan({ a: "ok", b: "ok", c: "ok" }),
    });
    expect(logins).toBe(1);
    expect(await claude.calls()).toEqual(["a", "a"]);
    expect(asked).toHaveLength(1);
    expect(err).toContain("claude-a is signed in.");
  });

  it("a refused model: the not-answering line, no prompt, and the next is asked", async () => {
    const claude = await standIn({ a: "refuse", b: "ok", c: "ok" });
    await threeClaudes();
    expect(await start(claude.binary, { answer: "y" })).toBe(0);
    expect(await claude.calls()).toEqual(["a", "b"]);
    expect(asked, "no sign-in is offered for an account that is fine").toEqual(
      [],
    );
    expect(logins).toBe(0);
    expect(err).toContain("claude-a — a did not answer its check");
    /* The CLI's own line, and not its context-window warning. */
    expect(err).toContain("There's an issue with the selected model");
    expect(err).not.toContain("needs sign-in");
    expect(err).not.toMatch(/\bplan\b/u);
  });

  it("makes no call when nobody is at the terminal", async () => {
    const claude = await standIn({ a: "signed-out", b: "ok", c: "ok" });
    await threeClaudes();
    await start(claude.binary, { interactive: false });
    expect(await claude.calls()).toEqual([]);
    expect(asked).toEqual([]);
  });
});
