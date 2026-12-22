import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { say, sleep } from "../cli/output.js";
import { PLUG_TEST_GITHUB_LATENCY_MS, PLUG_TEST_PHASE_TIMEOUT_MS } from "../constants.js";
import { writeRunNow } from "../control/requests.js";
import type { LogLine } from "../log/night-log.js";
import { Paths } from "../paths.js";
import { duplicateEffects, readEffects } from "../tools/replay-github.js";

export interface PlugTestOptions {
  /** The CLI script to start (`dist/index.js`). */
  readonly entry: string;
  /** The repository's `nightcrawler.yml`. */
  readonly configFile: string;
  /** Fresh state folder for this run. */
  readonly root: string;
  readonly workspaceId: string;
  readonly repo: string;
  /** The step to kill inside (its GitHub call has been made, its journal entry still says started). */
  readonly killAt: {
    readonly stage: string;
    readonly step: string;
    /** The night-log event that says the step is inside its effect (default `github.effect`). */
    readonly event?: string;
  };
  /** Extra environment for the crew (`--docker`: NC_PLUG_SANDBOX_IMAGE). */
  readonly env?: Readonly<Record<string, string>>;
  /** Waits, after the kill line, until the effect really is in flight (`--docker`: lease and container exist). */
  readonly beforeKill?: (caseId: string) => Promise<void>;
  /** More problems found after the case finished (`--docker`: a lease or container left behind). */
  readonly afterCount?: (caseId: string) => Promise<readonly string[]>;
}

export interface PlugTestReport {
  readonly ok: boolean;
  readonly caseId: string;
  readonly resumeLine: string;
  readonly effects: Readonly<Record<string, number>>;
  readonly duplicates: number;
  readonly problems: readonly string[];
}

/**
 * The pull-the-plug test, keyless: start the crew on a recorded case, wait until the named sub-step is inside
 * its GitHub call, SIGKILL the whole process group, start again, wait for the case to finish, then count side
 * effects (replay GitHub) and journal entries. Any duplicate or missing effect fails it.
 */
export async function runPlugTest(options: PlugTestOptions): Promise<PlugTestReport> {
  const paths = new Paths(options.root);
  mkdirSync(paths.state, { recursive: true });
  writeRunNow(paths, options.workspaceId, options.repo);

  const crews: ChildProcess[] = [];
  try {
    say(`1/4 starting the crew in ${options.root}`);
    const first = startCrew(options, "start-1.log");
    crews.push(first);
    const { stage, step, event = "github.effect" } = options.killAt;
    const killLine = await waitForLine(paths, options.workspaceId, (l) => l.event === event && l.stage === stage && l.step === step);
    const caseId = killLine.caseId ?? "";
    await options.beforeKill?.(caseId);
    const inside = event === "github.effect" ? "GitHub said yes" : `${event} in flight`;
    say(`2/4 case ${caseId} is inside ${stage}/${step}: ${inside}, the journal says started. SIGKILL.`);
    killGroup(first, "SIGKILL");
    await exited(first);

    say("3/4 restarting (the dead worker's lease frees within 15 s)");
    const second = startCrew(options, "start-2.log");
    crews.push(second);
    const resumed = await waitForLine(paths, options.workspaceId, (l) => l.event === "case.resumed" && l.caseId === caseId);
    await waitForLine(paths, options.workspaceId, (l) => l.event === "case.completed" && l.caseId === caseId);
    writeFileSync(paths.stopFile, "plug-test\n");
    // ref: false, or the unused timer keeps the finished test open for the whole timeout.
    await Promise.race([exited(second), delay(PLUG_TEST_PHASE_TIMEOUT_MS, undefined, { ref: false })]);

    say("4/4 counting side effects and journal entries");
    const report = await count(paths, options, caseId, resumed.detail);
    const more = (await options.afterCount?.(caseId)) ?? [];
    return more.length === 0 ? report : { ...report, ok: false, problems: [...report.problems, ...more] };
  } finally {
    // Never leave a crew running behind us, also when a phase times out.
    crews.forEach((crew) => killGroup(crew, "SIGKILL"));
  }
}

async function count(paths: Paths, options: PlugTestOptions, caseId: string, resumeLine: string): Promise<PlugTestReport> {
  const effects = readEffects(paths.replayGithub(options.workspaceId));
  const dupes = duplicateEffects(effects);
  const byKind: Record<string, number> = { push: 0, pr: 0, comment: 0, label: 0, merge: 0 };
  for (const e of effects) {
    byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
  }
  const problems = Object.entries(byKind).filter(([, n]) => n !== 1).map(([kind, n]) => `expected 1 ${kind}, found ${n}`);
  const journalDupes = await journalDuplicates(paths, `${options.workspaceId}/${caseId}/`);
  problems.push(...dupes.map((d) => `duplicate ${d.kind} ${d.key} x${d.count}`), ...journalDupes);
  return {
    ok: problems.length === 0,
    caseId,
    resumeLine,
    effects: byKind,
    duplicates: dupes.reduce((n, d) => n + d.count - 1, 0) + journalDupes.length,
    problems,
  };
}

/** Steps journaled `succeeded` more than once (the journal's own keys make this impossible; we check anyway). */
async function journalDuplicates(paths: Paths, prefix: string): Promise<string[]> {
  const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
  try {
    const records = (await journal.list({ status: "succeeded" })).filter((r) => r.taskId.startsWith(prefix));
    const seen = new Map<string, number>();
    for (const r of records) {
      const key = `${r.taskId}#${r.epochId}#${r.stepId}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    return [...seen.entries()].filter(([, n]) => n > 1).map(([key, n]) => `journal step ${key} succeeded ${n} times`);
  } finally {
    journal.close();
  }
}

function startCrew(options: PlugTestOptions, logName: string): ChildProcess {
  const out = openSync(path.join(options.root, logName), "a");
  // detached: the crew gets its own process group, so one kill reaches the supervisor and every child.
  return spawn(
    process.execPath,
    [options.entry, "start", "--root", options.root, "--config", options.configFile, "--api-port", "0"],
    {
      detached: true,
      stdio: ["ignore", out, out],
      env: { ...process.env, NC_REPLAY_GITHUB_LATENCY_MS: String(PLUG_TEST_GITHUB_LATENCY_MS), ...options.env },
    },
  );
}

function killGroup(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (proc.pid === undefined) {
    return;
  }
  try {
    process.kill(-proc.pid, signal);
  } catch {
    // Already gone.
  }
}

function exited(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => proc.once("exit", () => resolve()));
}

export async function waitForLine(paths: Paths, workspaceId: string, match: (line: LogLine) => boolean): Promise<LogLine> {
  const deadline = Date.now() + PLUG_TEST_PHASE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const found = readLog(paths, workspaceId).find(match);
    if (found !== undefined) {
      return found;
    }
    await sleep(100);
  }
  throw new Error(`timed out after ${PLUG_TEST_PHASE_TIMEOUT_MS} ms waiting for the night log; see the start-*.log files`);
}

export function readLog(paths: Paths, workspaceId: string): LogLine[] {
  const dir = path.dirname(paths.runLog(workspaceId, "2000-01-01"));
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) => readFileSync(path.join(dir, f), "utf8").split("\n"))
    .filter((l) => l.trim().length > 0)
    .flatMap(parseLine);
}

/** A line being written right now may be torn; it is read again on the next poll. */
function parseLine(text: string): LogLine[] {
  try {
    return [JSON.parse(text) as LogLine];
  } catch {
    return [];
  }
}
