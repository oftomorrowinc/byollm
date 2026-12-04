import {
  type ClaimedStub,
  type JobPayload,
  generateKeys,
  signRequest,
} from "@byollm/protocol";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeCliBackend } from "./backends/claude-cli.js";
import { CodexCliBackend } from "./backends/codex-cli.js";
import {
  modelRefusal,
  observedModelRefusals,
} from "./backends/model-refusal.js";
import { Budgets } from "./budgets.js";
import { ProtocolClient } from "./client.js";
import { DaemonConfig, resolveConfig } from "./config.js";
import { IngressLog } from "./ingress.js";
import { Runner, type RunnerEvent } from "./runner.js";
import { authNote, serviceLine } from "./service-line.js";
import { readServiceStates, writeServiceStates } from "./service-states.js";
import { SpendLedger } from "./spend.js";
import { removeTemp, testControlPlane } from "./test-support.js";

/**
 * One start check for each subscription, and a model that fails a job is
 * withdrawn and comes back by itself — #12049, under #11174 part 5 B, lines
 * (b), (e) and 7 ix.
 *
 * Driven through the real backends and stand-in binaries that print what the
 * real CLIs printed, word for word (`__refusals__/`). A test written against a
 * synthetic `model-not-found` would prove the runner reacts to a code; these
 * prove the CLI's own words become that code.
 */
const HERE = fileURLToPath(new URL("./__refusals__/", import.meta.url));
const recorded = (name: string): string =>
  readFileSync(join(HERE, name), "utf8");

const CLAUDE_STDOUT = recorded("claude-code-2.1.332.stdout.txt");
const CLAUDE_STDERR = recorded("claude-code-2.1.332.stderr.txt");
const CODEX_PRINTED = recorded("codex-cli-0.149.1.txt");
/** The provider error Codex 0.149.1 printed after `ERROR: `. */
const CODEX_ERROR = (
  CODEX_PRINTED.split("\n").find((line) => line.startsWith("ERROR: ")) ?? ""
).slice("ERROR: ".length);

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "byollm-withdrawn-"));
});

afterEach(async () => {
  await removeTemp(dir);
});

type How = "ok" | "refuse" | "signed-out" | "unknown";

/**
 * A stand-in CLI: `--version` answers, and a real call does what `plan.json`
 * says for its model and writes the model to `calls.log`. Each call there is
 * one call that would have reached the vendor — `--version` is not logged.
 */
async function standIn(
  cli: "claude" | "codex",
  plan: Record<string, How>,
  options: { codexExit?: number } = {},
): Promise<{
  binary: string;
  calls: () => Promise<string[]>;
  plan: (next: Record<string, How>) => Promise<void>;
}> {
  const planPath = join(dir, `${cli}-plan.json`);
  const logPath = join(dir, `${cli}-calls.log`);
  await writeFile(planPath, JSON.stringify(plan));
  await writeFile(logPath, "");
  const binary = join(dir, `fake-${cli}.mjs`);
  const codexExit = options.codexExit ?? 0;
  const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const argv = process.argv;
if (argv.includes("--version")) {
  console.log(${JSON.stringify(cli === "claude" ? "2.1.332 (Claude Code)" : "codex-cli 0.149.1")});
  process.exit(0);
}
const model = argv[argv.indexOf("--model") + 1];
appendFileSync(${JSON.stringify(logPath)}, model + "\\n");
const how = JSON.parse(readFileSync(${JSON.stringify(planPath)}, "utf8"))[model] ?? "ok";
const cli = ${JSON.stringify(cli)};
const line = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
if (cli === "claude") {
  if (how === "ok") { process.stdout.write("ok\\n"); process.exit(0); }
  if (how === "refuse") {
    process.stdout.write(${JSON.stringify(CLAUDE_STDOUT)});
    process.stderr.write(${JSON.stringify(CLAUDE_STDERR)});
    process.exit(1);
  }
  if (how === "signed-out") {
    process.stdout.write("Not logged in \\u00b7 Please run /login\\n");
    process.exit(1);
  }
  process.stderr.write("Error: the stream closed in a way nobody has filed\\n");
  process.exit(1);
}
line({ type: "thread.started", thread_id: "t" });
line({ type: "turn.started" });
if (how === "ok") {
  line({ type: "item.completed", item: { type: "agent_message", text: "ok" } });
  line({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
  process.exit(0);
}
const message = how === "refuse" ? ${JSON.stringify(CODEX_ERROR)}
  : how === "signed-out" ? "Not logged in. Please log in to continue."
  : "the stream closed in a way nobody has filed";
line({ type: "error", message });
line({ type: "turn.failed", error: { message } });
process.exit(${String(codexExit)});
`;
  await writeFile(binary, script, "utf8");
  await chmod(binary, 0o755);
  return {
    binary,
    calls: async () =>
      (await readFile(logPath, "utf8")).split("\n").filter((l) => l !== ""),
    plan: (next) => writeFile(planPath, JSON.stringify(next)),
  };
}

const request = (model: string) => ({
  model,
  prompt: "Reply with the single word: ok",
  timeoutMs: 20_000,
  maxOutputBytes: 8 * 1024,
  signal: new AbortController().signal,
});

describe("the recorded refusals", () => {
  it("are what the files hold, and each filing matches its own output", () => {
    for (const seen of observedModelRefusals) {
      expect(seen.seenOn, seen.verbatim).toMatch(/\d/);
      expect(seen.seenAt, seen.verbatim).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(seen.pattern.test(seen.verbatim), seen.verbatim).toBe(true);
      /* Observed, not written: the verbatim is a line of a recorded file. */
      expect(
        [CLAUDE_STDOUT, CODEX_PRINTED].some((file) =>
          file.split("\n").includes(seen.verbatim),
        ),
        seen.verbatim,
      ).toBe(true);
    }
  });

  it("does not take Claude Code's context-window warning for the refusal", () => {
    /* It is printed for any id the CLI does not know, including a real model
       newer than the CLI. Matching it would withdraw a model that answers. */
    expect(modelRefusal(CLAUDE_STDERR)).toBeUndefined();
    expect(modelRefusal(`${CLAUDE_STDOUT}\n${CLAUDE_STDERR}`)).toBe(
      CLAUDE_STDOUT.trim(),
    );
  });

  it("says nothing about words it has never met", () => {
    for (const said of [
      "Error: model gpt-5 is not available to this account",
      "the upstream connection closed",
      "Not logged in · Please run /login",
      "This model is not supported in your region",
      "",
    ]) {
      expect(modelRefusal(said), said).toBeUndefined();
    }
  });
});

describe("a CLI that refuses its model, through the real backend", () => {
  it("claude-cli: a model that does not exist is `model-not-found`, with the CLI's line", async () => {
    const cli = await standIn("claude", { nope: "refuse" });
    const result = await new ClaudeCliBackend(cli.binary).execute(
      request("nope"),
    );
    expect(result).toMatchObject({ ok: false, code: "model-not-found" });
    if (!result.ok) {
      expect(result.message).toContain(
        "There's an issue with the selected model",
      );
      expect(result.message).not.toContain("context window");
    }
  });

  it("codex-cli: the 0.149.1 refusal is `model-not-found`, whether it exits 0 or not", async () => {
    for (const codexExit of [0, 1]) {
      const cli = await standIn("codex", { nope: "refuse" }, { codexExit });
      const result = await new CodexCliBackend(cli.binary).execute(
        request("nope"),
      );
      expect(result, `exit ${String(codexExit)}`).toMatchObject({
        ok: false,
        code: "model-not-found",
      });
      if (!result.ok) {
        expect(result.message).toContain("is not supported when using Codex");
      }
    }
  });

  it("a sign-in is still a sign-in, and unknown words are still `backend-error`", async () => {
    const claude = await standIn("claude", { a: "signed-out", b: "unknown" });
    const backend = new ClaudeCliBackend(claude.binary);
    expect(await backend.execute(request("a"))).toMatchObject({
      code: "unauthorized",
    });
    expect(await backend.execute(request("b"))).toMatchObject({
      code: "backend-error",
    });
  });

  it("the check call says how it failed", async () => {
    const claude = await standIn("claude", { a: "signed-out", b: "refuse" });
    const backend = new ClaudeCliBackend(claude.binary);
    expect(await backend.canary("a")).toMatchObject({
      healthy: false,
      failure: "unauthorized",
    });
    expect(await backend.canary("b")).toMatchObject({
      healthy: false,
      failure: "model-not-found",
    });
  });
});

/* ---------------------------------------------------------------------- */
/* The runner, with three Claude services and the real backend.            */

const TEST_KEYS = generateKeys(1_800_000_000_000);
const plane = testControlPlane();

const THREE_CLAUDES = {
  claude: { type: "claude-cli", model: "opus", kinds: ["llm.generate"] },
  "claude-sonnet": {
    type: "claude-cli",
    model: "sonnet",
    kinds: ["llm.generate"],
  },
  "claude-haiku": {
    type: "claude-cli",
    model: "haiku",
    kinds: ["llm.generate"],
  },
};

const upstream = () => {
  const beats: {
    capabilities: { service: string }[];
    paused?: unknown;
  }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    if (!req.url.endsWith("/heartbeat")) {
      return Response.json({ jobs: [], leaseMs: 30_000 });
    }
    beats.push((await req.json()) as (typeof beats)[number]);
    return Response.json({
      sites: {},
      cancel: [],
      lost: [],
      serverTime: Date.now(),
      awaitingConsent: [],
    });
  };
  return { beats, fetch: fetchImpl };
};

async function makeRunner(options: {
  services: Record<string, unknown>;
  backend: (type: string) => unknown;
  now: () => number;
  events?: RunnerEvent[];
  fetch?: typeof fetch;
}) {
  const loaded = resolveConfig(
    DaemonConfig.parse({
      services: options.services,
      defaults: { "llm.generate": Object.keys(options.services)[0] },
    }),
  );
  const budgets = new Budgets(join(dir, "b.json"), loaded.config.community);
  await budgets.load(Date.now());
  const spend = new SpendLedger(join(dir, "spend.json"));
  await spend.load(Date.now());
  const ingress = new IngressLog({
    path: join(dir, "ingress.log"),
    communityPromptDays: 7,
    keepSelfPrompts: true,
  });
  return new Runner({
    controlPlanePublic: plane.controlPlanePublic,
    client: new ProtocolClient({
      origin: "https://app.test",
      identity: {
        runnerId: "runner_1",
        sign: (input) => signRequest(TEST_KEYS, input).signature,
      },
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    }),
    runnerId: "runner_1",
    owner: "me",
    daemonVersion: "0.0.0",
    loaded,
    budgets,
    spend,
    ingress,
    backendFactory: (route) => options.backend(route.backendId) as never,
    now: options.now,
    onEvent: (event) => options.events?.push(event),
  });
}

const job = (
  service: string,
  id = "job_1",
): ClaimedStub & { payload: JobPayload; service: string } => ({
  id,
  service,
  kind: "llm.generate",
  payload: { prompt: "hello" },
  audience: "private",
  owner: "me",
  site: "BYOLLM-TEST-SITE-KEY-ID",
  sizeClass: "small",
  streaming: false,
  deadlineAt: Date.now() + 60_000,
  lease: {
    id: `lease_${id}`,
    runnerId: "runner_1",
    expiresAt: Date.now() + 60_000,
  },
  grant: plane.sign({ jobId: id, user: "me", service }),
});

const advertised = (caps: readonly { service: string }[]): string[] =>
  [...new Set(caps.map((c) => c.service))].sort();

describe("one start check for each subscription", () => {
  it("three Claude services: one Claude call at start, on the first, and all three advertised", async () => {
    const cli = await standIn("claude", {});
    const runner = await makeRunner({
      services: THREE_CLAUDES,
      backend: () => new ClaudeCliBackend(cli.binary),
      now: () => 1_000,
    });
    const caps = await runner.detectCapabilities({ canary: true });
    expect(await cli.calls()).toEqual(["opus"]);
    expect(advertised(caps)).toEqual([
      "claude",
      "claude-haiku",
      "claude-sonnet",
    ]);
    /* The two trusted ones claim no check: `unknown`, not `answers`. */
    expect(runner.serviceStates.get("claude")?.state.kind).toBe("answers");
    expect(runner.serviceStates.get("claude-haiku")?.state.kind).toBe(
      "unknown",
    );
  });

  it("the first check fails on a sign-in: all three withdrawn, none called again before the minute", async () => {
    const cli = await standIn("claude", {
      opus: "signed-out",
      sonnet: "signed-out",
      haiku: "signed-out",
    });
    let now = 1_000;
    const runner = await makeRunner({
      services: THREE_CLAUDES,
      backend: () => new ClaudeCliBackend(cli.binary),
      now: () => now,
    });
    expect(await runner.detectCapabilities({ canary: true })).toEqual([]);
    expect(await cli.calls()).toEqual(["opus"]);
    for (const service of Object.keys(THREE_CLAUDES)) {
      const report = runner.serviceStates.get(service);
      expect(report?.state.kind, service).toBe("signed-out");
      expect(report?.signIn, service).toBe("run `claude` in a terminal");
    }

    now += 10_000;
    await runner.detectCapabilities();
    now += 49_999;
    await runner.detectCapabilities();
    expect(await cli.calls(), "nothing before the minute").toEqual(["opus"]);

    /* At the minute each is asked again, as a signed-out service always was. */
    now += 1;
    await runner.detectCapabilities();
    expect((await cli.calls()).length).toBeGreaterThan(1);
  });

  it("the first check is refused for its model: it is withdrawn, the second is checked, the third advertised", async () => {
    const cli = await standIn("claude", { opus: "refuse" });
    const events: RunnerEvent[] = [];
    const runner = await makeRunner({
      services: THREE_CLAUDES,
      backend: () => new ClaudeCliBackend(cli.binary),
      now: () => 1_000,
      events,
    });
    const caps = await runner.detectCapabilities({ canary: true });
    expect(await cli.calls()).toEqual(["opus", "sonnet"]);
    expect(advertised(caps)).toEqual(["claude-haiku", "claude-sonnet"]);
    expect(runner.serviceStates.get("claude")?.state).toMatchObject({
      kind: "not-answering",
      model: "opus",
      since: 1_000,
    });
    expect(events.map((e) => e.type)).toContain("service-not-answering");
    expect(events.map((e) => e.type)).not.toContain("service-not-signed-in");
  });

  it("a local backend is checked as it always was — no check call at all", async () => {
    /* Local and metered backends have no canary, and none is invented. The
       subscription rule is about the two CLIs. */
    const http = {
      id: "openai-http",
      class: "http",
      stopReasons: { kind: "unavailable", why: "a test double" },
      health: () => Promise.resolve({ healthy: true, models: ["m"] }),
      execute: () =>
        Promise.resolve({
          ok: false,
          code: "model-not-found",
          message: "model m not found",
          durationMs: 1,
        }),
    };
    let now = 1_000;
    const runner = await makeRunner({
      services: {
        local: {
          type: "openai-http",
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "m",
          kinds: ["llm.generate"],
        },
      },
      backend: () => http,
      now: () => now,
    });
    expect(
      advertised(await runner.detectCapabilities({ canary: true })),
    ).toEqual(["local"]);
    /* And its `model-not-found` withdraws nothing: no check to bring it back
       with, and a check there can load a model or cost money. */
    await runner.runJob(job("local"));
    now += 60_000;
    expect(advertised(await runner.detectCapabilities())).toEqual(["local"]);
  });
});

describe("a job that fails on its model", () => {
  for (const cli of ["claude", "codex"] as const) {
    it(`${cli}: withdrawn at the next heartbeat, not paused, checked again at the minute, and back when it answers`, async () => {
      const services =
        cli === "claude"
          ? THREE_CLAUDES
          : {
              codex: {
                type: "codex-cli",
                model: "gpt-a",
                kinds: ["llm.generate"],
              },
              "codex-quick": {
                type: "codex-cli",
                model: "gpt-q",
                kinds: ["llm.generate"],
              },
            };
      const failing = cli === "claude" ? "claude-haiku" : "codex-quick";
      const failingModel = cli === "claude" ? "haiku" : "gpt-q";
      const stand = await standIn(cli, {});
      const make = () =>
        cli === "claude"
          ? new ClaudeCliBackend(stand.binary)
          : new CodexCliBackend(stand.binary);
      let now = Date.now();
      const up = upstream();
      const events: RunnerEvent[] = [];
      const runner = await makeRunner({
        services,
        backend: make,
        now: () => now,
        events,
        fetch: up.fetch,
      });

      await runner.detectCapabilities({ canary: true });
      const atStart = (await stand.calls()).length;
      expect(atStart, "one check for the subscription").toBe(1);

      await runner.tick();
      expect(advertised(up.beats[0]?.capabilities ?? [])).toContain(failing);

      // The plan stops answering this model while the daemon runs.
      await stand.plan({ [failingModel]: "refuse" });
      const ran = await runner.runJob(job(failing));
      expect(ran.outcome.outcome).toBe("error");

      await runner.tick();
      const beat = up.beats[1];
      expect(advertised(beat?.capabilities ?? [])).not.toContain(failing);
      expect(beat, "withdrawn is not paused").not.toHaveProperty("paused");
      expect(runner.serviceStates.get(failing)?.state).toMatchObject({
        kind: "not-answering",
        model: failingModel,
      });
      expect(events.map((e) => e.type)).toContain("service-not-answering");

      const afterJob = (await stand.calls()).length;
      now += 30_000;
      await runner.tick();
      expect((await stand.calls()).length, "nothing before the minute").toBe(
        afterJob,
      );

      // At the minute: the check call, on that model and on nothing else.
      now += 30_000;
      await runner.tick();
      const retried = (await stand.calls()).slice(afterJob);
      expect(retried).toEqual([failingModel]);
      expect(advertised(up.beats.at(-1)?.capabilities ?? [])).not.toContain(
        failing,
      );

      // Its check answers again: back in the next capabilities.
      await stand.plan({});
      now += 60_000;
      await runner.tick();
      expect(advertised(up.beats.at(-1)?.capabilities ?? [])).toContain(
        failing,
      );
      expect(events.map((e) => e.type)).toContain("service-answering");
      expect(runner.serviceStates.get(failing)?.state.kind).not.toBe(
        "not-answering",
      );

      /* A service that answers is never called by any retry: every call after
         the start was the failing model's — the job and its checks. */
      const sinceStart = (await stand.calls()).slice(atStart);
      expect(new Set(sinceStart)).toEqual(new Set([failingModel]));
    });
  }

  it("words the matcher does not know withdraw nothing, as before", async () => {
    const stand = await standIn("claude", {});
    let now = Date.now();
    const up = upstream();
    const runner = await makeRunner({
      services: THREE_CLAUDES,
      backend: () => new ClaudeCliBackend(stand.binary),
      now: () => now,
      fetch: up.fetch,
    });
    await runner.detectCapabilities({ canary: true });
    await stand.plan({ haiku: "unknown" });
    await runner.runJob(job("claude-haiku"));
    now += 1_000;
    await runner.tick();
    expect(advertised(up.beats.at(-1)?.capabilities ?? [])).toContain(
      "claude-haiku",
    );
  });
});

describe("what the owner reads", () => {
  it("a sign-in reads as signed out with its remedy; a refused model reads as the new state, with the CLI's line and no sign-in", async () => {
    const path = join(dir, "services.json");
    await writeServiceStates(
      path,
      new Map([
        [
          "claude",
          {
            state: { kind: "signed-out" as const, detail: "Not logged in" },
            signIn: "run `claude` in a terminal",
          },
        ],
        [
          "claude-haiku",
          {
            state: {
              kind: "not-answering" as const,
              model: "haiku",
              detail: `the claude CLI refused the model: ${CLAUDE_STDOUT.trim()}`,
              since: Date.parse("2027-01-12T09:14:00"),
            },
            signIn: "run `claude` in a terminal",
          },
        ],
      ]),
    );
    const read = await readServiceStates(path);

    const signedOut = authNote({
      service: "claude",
      device: "Lis's Mac",
      report: read.get("claude"),
    });
    expect(signedOut?.line).toContain("needs sign-in");
    expect(signedOut?.line).toContain("run `claude` in a terminal");

    const refused = authNote({
      service: "claude-haiku",
      device: "Lis's Mac",
      report: read.get("claude-haiku"),
    });
    expect(refused?.line).toContain("haiku did not answer its check");
    expect(refused?.line).toContain("since");
    expect(refused?.line).toContain("tries it again every minute");
    expect(refused?.line).not.toMatch(/sign|plan|log ?in/i);
    expect(refused?.detail).toContain(
      "There's an issue with the selected model",
    );
  });

  it("never says the plan lacks the model, even when the CLI's words read that way", () => {
    const said = serviceLine({
      service: "codex",
      device: "Todd's Mac",
      state: {
        kind: "not-answering",
        model: "gpt-6.2-astra",
        detail: CODEX_ERROR,
      },
    });
    expect(said.line).not.toMatch(/plan|account|sign/i);
  });
});
