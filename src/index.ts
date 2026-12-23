#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { nightOf, type LogLine } from "./log/night-log.js";
import { deliverReport } from "./report/deliver.js";
import { buildReport, caseTitles, repoLookup } from "./report/report.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runApi } from "./api/server.js";
import { errorText, say, warn } from "./cli/output.js";
import { loadConfig } from "./config/load.js";
import { loadDotenv } from "./config/secrets.js";
import { dockerBinary, requireDocker } from "./config/docker.js";
import { doctorTable, runCommand, runDoctor } from "./live/doctor.js";
import { prepareLiveSecrets } from "./live/startup.js";
import { writeRestartFrom, writeRunNow } from "./control/requests.js";
import { CaseQueue } from "./queue/case-queue.js";
import { CaseIdSchema, STAGES } from "./schemas/case.js";
import { Paths, packageRoot } from "./paths.js";
import { runPlugTest, type PlugTestReport } from "./plugtest/plug-test.js";
import { dockerPlugOptions, type PlugTestBase } from "./plugtest/docker-phase.js";
import { PLUG_TEST_SANDBOX_IMAGE } from "./constants.js";
import { dockerRunner } from "./witness/witness.js";
import { hasFixture } from "./replay/fixture.js";
import { runScheduler } from "./schedule/scheduler.js";
import type { Config } from "./schemas/config.js";
import { exitWithSupervisor } from "./supervisor/lifeline.js";
import { runSupervisor } from "./supervisor/supervisor.js";
import { runWorker } from "./worker/worker.js";

const USAGE = `Usage: nightcrawler <command> [options]

  start [--live]            run the supervisor (api, scheduler, workers) until "stop"; --live adds the
                            nightly schedule, GitHub/SonarQube polling and live GitHub (needs the secrets)
  doctor                    check each live adapter can be reached and print a table
  stop                      ask a running crew to finish the current step and exit
  run-now <ws> <repo>       queue the recorded case for a workspace's repo (M1: replays/<ws>/<repo>)
  restart-from <ws> <case> <stage>   run a case that is not queued or running again from a stage
  plug-test --replay        kill -9 mid-stage, restart, and count duplicates (no API keys, no Docker)
  plug-test --replay --docker   also kill -9 inside Reproduce while the real DockerSandbox runs
  report <ws> [night]       write the morning report to reports/<ws>/<night>.md

Options: --root <dir> (default: .)  --config <file> (default: <root>/nightcrawler.yml)
         --workers <n>  --api-port <port>`;

const OPTIONS = {
  root: { type: "string" },
  config: { type: "string" },
  workers: { type: "string" },
  "api-port": { type: "string" },
  "worker-id": { type: "string" },
  replay: { type: "boolean" },
  live: { type: "boolean" },
  docker: { type: "boolean" },
  help: { type: "boolean" },
} as const;

type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

function context(flags: Flags): { paths: Paths; configFile: string; config: Config } {
  const root = path.resolve(flags.root ?? ".");
  const configFile = path.resolve(flags.config ?? path.join(root, "nightcrawler.yml"));
  return { paths: new Paths(root), configFile, config: loadConfig(configFile) };
}

function intFlag(value: string | undefined, name: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`--${name} must be a whole number`);
  }
  return n;
}

async function start(flags: Flags): Promise<void> {
  const { paths, configFile, config } = context(flags);
  const script = fileURLToPath(import.meta.url);
  const apiPort = intFlag(flags["api-port"], "api-port");
  const workers = intFlag(flags.workers, "workers");
  const live = flags.live === true;
  if (live) {
    warnBadEnvLines(prepareLiveSecrets(paths.root, config).badLines);
  }
  await runSupervisor({
    paths,
    config,
    ...(workers === undefined ? {} : { workers }),
    childArgs: (role, workerId) => [
      script, "child", role, "--root", paths.root, "--config", configFile,
      ...(workerId === undefined ? [] : ["--worker-id", workerId]),
      ...(apiPort === undefined ? [] : ["--api-port", String(apiPort)]),
      ...(live ? ["--live"] : []),
    ],
  });
}

function warnBadEnvLines(badLines: readonly number[]): void {
  if (badLines.length > 0) {
    warn(`.env: could not read line(s) ${badLines.join(", ")}`);
  }
}

async function doctor(flags: Flags): Promise<number> {
  const { paths, config } = context(flags);
  warnBadEnvLines(loadDotenv(path.join(paths.root, ".env")).badLines);
  const rows = await runDoctor({ config, env: process.env, run: runCommand, fetchImpl: fetch, docker: dockerBinary() });
  say(doctorTable(rows));
  return rows.every((r) => r.status === "ok") ? 0 : 1;
}

async function child(role: string | undefined, flags: Flags): Promise<void> {
  const { paths, config } = context(flags);
  exitWithSupervisor(paths, flags["worker-id"] ?? role ?? "child");
  const live = flags.live === true;
  if (live) {
    prepareLiveSecrets(paths.root, config);
  }
  if (role === "api") {
    await runApi(paths, intFlag(flags["api-port"], "api-port") ?? config.crew.apiPort);
  } else if (role === "scheduler") {
    await runScheduler({ paths, config, live });
  } else if (role === "worker" && flags["worker-id"] !== undefined) {
    const latency = intFlag(process.env["NC_REPLAY_GITHUB_LATENCY_MS"], "NC_REPLAY_GITHUB_LATENCY_MS");
    await runWorker({ paths, config, workerId: flags["worker-id"], live, ...(latency === undefined ? {} : { githubLatencyMs: latency }) });
  } else {
    throw new Error(`unknown child role ${role ?? "(none)"}`);
  }
}

function stop(flags: Flags): void {
  const paths = new Paths(path.resolve(flags.root ?? "."));
  mkdirSync(paths.state, { recursive: true });
  writeFileSync(paths.stopFile, `${new Date().toISOString()}\n`);
  say("stop requested: workers finish the current step and exit");
}

/** `restart-from <ws> <case> <stage>`: writes a restart request the running crew's scheduler picks up. */
function restartFrom(ws: string | undefined, id: string | undefined, stageArg: string | undefined, flags: Flags): void {
  if (ws === undefined || id === undefined || stageArg === undefined) {
    throw new Error("usage: nightcrawler restart-from <workspace> <caseId> <stage>");
  }
  const { paths, config } = context(flags);
  if (!config.workspaces.some((w) => w.id === ws)) {
    throw new Error(`no workspace ${ws} (see nightcrawler.yml)`);
  }
  const stage = STAGES.find((s) => s === stageArg.toLowerCase());
  if (stage === undefined) {
    throw new Error(`unknown stage ${stageArg}; use one of ${STAGES.join(", ")}`);
  }
  mkdirSync(paths.state, { recursive: true });
  const queue = new CaseQueue({ workspaces: config.workspaces, databasePath: paths.queue });
  let known: boolean;
  try {
    known = CaseIdSchema.safeParse(id).success && queue.itemsFor(ws, id).length > 0;
  } finally {
    queue.close();
  }
  if (!known) {
    throw new Error(`no case ${id} in workspace ${ws}`);
  }
  writeRestartFrom(paths, ws, id, stage);
  say(`restart requested: case ${id} runs again from ${stage.charAt(0).toUpperCase()}${stage.slice(1)} when the crew picks up the request`);
}

function runNow(ws: string | undefined, repo: string | undefined, flags: Flags): void {
  if (ws === undefined || repo === undefined) {
    throw new Error("usage: nightcrawler run-now <workspace> <repo>");
  }
  const { paths, config } = context(flags);
  const workspace = config.workspaces.find((w) => w.id === ws);
  if (workspace === undefined || !workspace.repos.some((r) => r.name === repo)) {
    throw new Error(`no repo ${repo} in workspace ${ws} (see nightcrawler.yml)`);
  }
  if (!hasFixture(ws, repo)) {
    throw new Error(`M1 runs recorded cases only, and replays/${ws}/${repo}/case.json does not exist`);
  }
  writeRunNow(paths, ws, repo);
  say(`queued run-now for ${ws}/${repo}; the scheduler picks it up when the crew is running`);
}

/** One night's log lines; none if the file isn't there. */
function readRunLog(file: string): LogLine[] {
  return existsSync(file)
    ? readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as LogLine)
    : [];
}

/** The repo name each of a workspace's queued cases ran on (case payloads), so the report can link its PRs. */
function caseRepos(paths: Paths, config: Config, ws: string): ReadonlyMap<string, string> {
  if (!existsSync(paths.queue)) {
    return new Map();
  }
  const queue = new CaseQueue({ workspaces: config.workspaces, databasePath: paths.queue });
  try {
    return new Map(queue.list().filter((i) => i.tenantId === ws).flatMap((i) => {
      const p = i.payload as { caseId?: unknown; repo?: unknown };
      return typeof p.caseId === "string" && typeof p.repo === "string" ? [[p.caseId, p.repo] as const] : [];
    }));
  } finally {
    queue.close();
  }
}

/** Build the morning report for a workspace's night from its log and write it to reports/<ws>/<night>.md. */
async function report(ws: string | undefined, nightArg: string | undefined, flags: Flags): Promise<void> {
  const { paths, config } = context(flags);
  const workspace = config.workspaces.find((w) => w.id === ws);
  if (ws === undefined || workspace === undefined) {
    throw new Error("usage: nightcrawler report <workspace> [YYYY-MM-DD]");
  }
  const night = nightArg ?? nightOf(new Date());
  const file = paths.runLog(ws, night);
  const logDir = path.dirname(file);
  const nights = existsSync(logDir) ? readdirSync(logDir).filter((f) => f.endsWith(".jsonl") && f <= path.basename(file)) : [];
  const titles = caseTitles(nights.flatMap((f) => readRunLog(path.join(logDir, f))));
  const repoOf = repoLookup(workspace.repos, caseRepos(paths, config, ws));
  const markdown = buildReport({ workspaceId: ws, night, lines: readRunLog(file), budgetUsd: workspace.budgets?.perNight.usd ?? 0, titles, repoOf });
  const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
  try {
    const out = await deliverReport({ paths, journal, workspaceId: ws, night, markdown });
    say(markdown);
    say(`\n${out.skipped ? "already written" : "written"}: ${out.file}`);
  } finally {
    journal.close();
  }
}

async function plugTest(flags: Flags): Promise<number> {
  if (flags.replay !== true) {
    throw new Error("the live plug-test needs GitHub (M3); run: nightcrawler plug-test --replay");
  }
  const repoRoot = packageRoot();
  const root = path.resolve(flags.root ?? path.join(repoRoot, ".nightcrawler", `plug-test-${Date.now()}`));
  const base: PlugTestBase = {
    entry: fileURLToPath(import.meta.url),
    configFile: path.resolve(flags.config ?? path.join(repoRoot, "nightcrawler.yml")),
    root,
    workspaceId: "petclinic-team",
    repo: "petclinic-night",
  };
  const reports = [printPlugReport(await runPlugTest({ ...base, killAt: { stage: "verify", step: "open-draft-pr" } }))];
  if (flags.docker === true) {
    say("\nReproduce: kill -9 while the real DockerSandbox runs test-run-1");
    const docker = dockerRunner(requireDocker(dockerBinary()));
    const image = process.env["NC_PLUG_SANDBOX_IMAGE"] ?? PLUG_TEST_SANDBOX_IMAGE;
    reports.push(printPlugReport(await runPlugTest(dockerPlugOptions({ ...base, root: `${root}-docker` }, docker, image))));
  }
  return reports.every((ok) => ok) ? 0 : 1;
}

function printPlugReport(report: PlugTestReport): boolean {
  say(report.resumeLine);
  say(`side effects: ${Object.entries(report.effects).map(([k, n]) => `${k} ${n}`).join(", ")}`);
  report.problems.forEach((p) => warn(`problem: ${p}`));
  say(`duplicates: ${report.duplicates}`);
  return report.ok;
}

async function main(argv: string[]): Promise<number> {
  const { values: flags, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  const [command, ...rest] = positionals;
  switch (command) {
    case "start":
      await start(flags);
      return 0;
    case "stop":
      stop(flags);
      return 0;
    case "run-now":
      runNow(rest[0], rest[1], flags);
      return 0;
    case "restart-from":
      restartFrom(rest[0], rest[1], rest[2], flags);
      return 0;
    case "plug-test":
      return plugTest(flags);
    case "report":
      await report(rest[0], rest[1], flags);
      return 0;
    case "doctor":
      return doctor(flags);
    case "child":
      await child(rest[0], flags);
      return 0;
    default:
      say(USAGE);
      return command === undefined || flags.help === true ? 0 : 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    warn(`nightcrawler: ${errorText(error)}`);
    process.exitCode = 1;
  },
);
