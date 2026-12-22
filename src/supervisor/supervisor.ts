import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { availableParallelism, hostname } from "node:os";
import { errorText, say, sleep } from "../cli/output.js";
import {
  CHILD_STOP_GRACE_MS,
  CONTROL_POLL_MS,
  MAX_WORKERS,
  RESTART_BACKOFF_BASE_MS,
  RESTART_BACKOFF_MAX_MS,
  RESTART_BACKOFF_RESET_AFTER_MS,
} from "../constants.js";
import { hostLog, type NightLog } from "../log/night-log.js";
import type { Paths } from "../paths.js";
import { CaseQueue } from "../queue/case-queue.js";
import type { Config } from "../schemas/config.js";
import { acquireHostLock, releaseHostLock } from "./host-lock.js";
import { supervisedEnv } from "./lifeline.js";

export interface SupervisorOptions {
  readonly paths: Paths;
  readonly config: Config;
  /** Arguments that start a child: `[script, "child", role, ...]` minus the role-specific part. */
  readonly childArgs: (role: string, workerId?: string) => string[];
  readonly workers?: number;
}

interface ChildSpec {
  readonly name: string;
  readonly args: string[];
}

interface ChildState {
  proc?: ChildProcess;
  failures: number;
  startedAt: number;
}

/** Exponential restart backoff: 0.5 s, 1 s, 2 s, ... capped at 30 s. */
export function restartDelay(failures: number): number {
  return Math.min(RESTART_BACKOFF_MAX_MS, RESTART_BACKOFF_BASE_MS * 2 ** Math.max(0, failures));
}

/** Stable worker ids per host (`<host>-w1`...), so a restarted worker has the same id as the one it replaces. */
export function workerIds(count: number, host: string = hostname()): string[] {
  const safeHost = trimDashes(host.toLowerCase().replace(/[^a-z0-9-]/g, "-")) || "host";
  return Array.from({ length: count }, (_, i) => `${safeHost}-w${i + 1}`);
}

/** Drop leading and trailing dashes without a regex (a `-+$` pattern backtracks on long dash runs). */
function trimDashes(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === "-") {
    start += 1;
  }
  while (end > start && text[end - 1] === "-") {
    end -= 1;
  }
  return text.slice(start, end);
}

export function defaultWorkerCount(): number {
  return Math.min(MAX_WORKERS, Math.max(1, Math.floor(availableParallelism() / 2)));
}

/**
 * `nightcrawler start`: hold the host lock, start the api, the scheduler and N workers as child processes,
 * restart any that die (with backoff), and stop them all on `nightcrawler stop` (state/STOP) or SIGTERM.
 */
export async function runSupervisor(options: SupervisorOptions): Promise<void> {
  const { paths, config } = options;
  const log = hostLog(paths);
  const ids = workerIds(options.workers ?? config.crew.workers ?? defaultWorkerCount());
  mkdirSync(paths.state, { recursive: true });
  const previous = acquireHostLock(paths.hostLock, { pid: process.pid, hostname: hostname(), workerIds: ids, startedAt: new Date().toISOString() });
  rmSync(paths.stopFile, { force: true });
  log.write({ agent: "supervisor", event: "supervisor.started", detail: `pid ${process.pid}, workers ${ids.join(", ")}` });
  say(`NightCrawler started (pid ${process.pid}) with ${ids.length} worker(s): ${ids.join(", ")}`);
  void waitForOldLeases(paths, config, [...new Set([...(previous?.workerIds ?? []), ...ids])], log);

  const specs: ChildSpec[] = [
    { name: "api", args: options.childArgs("api") },
    { name: "scheduler", args: options.childArgs("scheduler") },
    ...ids.map((id) => ({ name: id, args: options.childArgs("worker", id) })),
  ];
  const children = new Map<string, ChildState>(specs.map((s) => [s.name, { failures: 0, startedAt: 0 }]));
  let stopping = false;
  const requestStop = (): void => {
    stopping = true;
  };
  process.once("SIGTERM", requestStop);
  process.once("SIGINT", requestStop);

  const isStopping = (): boolean => stopping;
  for (const spec of specs) {
    launchChild(spec, children, log, isStopping);
  }

  while (!stopping && !existsSync(paths.stopFile)) {
    await sleep(CONTROL_POLL_MS);
  }
  stopping = true;
  await stopChildren([...children.values()], log);
  releaseHostLock(paths.hostLock, process.pid);
  rmSync(paths.stopFile, { force: true });
  log.write({ agent: "supervisor", event: "supervisor.stopped" });
  say("NightCrawler stopped");
}

/** Start one child and restart it with backoff whenever it dies, until the crew is stopping. */
function launchChild(spec: ChildSpec, children: Map<string, ChildState>, log: NightLog, isStopping: () => boolean): void {
  const state = children.get(spec.name);
  if (state === undefined || isStopping()) {
    return;
  }
  const proc = spawn(process.execPath, [...process.execArgv, ...spec.args], {
    // The IPC channel carries no messages: it closes when this process dies, and the child exits (lifeline.ts).
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    env: supervisedEnv(),
  });
  state.proc = proc;
  state.startedAt = Date.now();
  log.write({ agent: "supervisor", event: "child.started", detail: `${spec.name} pid ${proc.pid ?? "?"}` });
  proc.once("exit", (code, signal) => {
    state.proc = undefined;
    if (isStopping()) {
      return;
    }
    if (Date.now() - state.startedAt > RESTART_BACKOFF_RESET_AFTER_MS) {
      state.failures = 0;
    }
    const delay = restartDelay(state.failures);
    state.failures += 1;
    log.write({ agent: "supervisor", event: "child.exited", detail: `${spec.name} exited (${signal ?? code}); restart in ${delay} ms` });
    setTimeout(() => launchChild(spec, children, log, isStopping), delay);
  });
}

async function stopChildren(children: ChildState[], log: NightLog): Promise<void> {
  const running = children.map((c) => c.proc).filter((p): p is ChildProcess => p !== undefined && p.exitCode === null);
  log.write({ agent: "supervisor", event: "supervisor.stopping", detail: `${running.length} children; they finish the current step` });
  const exited = running.map((p) => new Promise<void>((resolve) => p.once("exit", () => resolve())));
  running.forEach((p) => p.kill("SIGTERM"));
  const timedOut = await Promise.race([Promise.all(exited).then(() => false), sleep(CHILD_STOP_GRACE_MS).then(() => true)]);
  if (timedOut) {
    running.filter((p) => p.exitCode === null && p.signalCode === null).forEach((p) => p.kill("SIGKILL"));
  }
}

/**
 * Omega's queue frees a dead worker's case only when its lease window ends (docs/research.md §8). Say so,
 * so a restart that waits up to 15 s doesn't look stuck.
 */
async function waitForOldLeases(paths: Paths, config: Config, ids: readonly string[], log: NightLog): Promise<void> {
  try {
    const queue = new CaseQueue({ workspaces: config.workspaces, databasePath: paths.queue });
    const held = queue.leasesHeldBy(ids);
    queue.close();
    if (held.length === 0) {
      return;
    }
    const cases = held.map((h) => `${h.workspaceId}/${h.caseId}`).join(", ");
    const message = `waiting for the old lease to expire (<= 15 s): ${cases}`;
    log.write({ agent: "supervisor", event: "lease.waiting", detail: message });
    say(message);
    await sleep(Math.max(0, Math.max(...held.map((h) => h.expiresAt)) - Date.now()));
    log.write({ agent: "supervisor", event: "lease.expired", detail: `${cases} back in the queue` });
    say(`old lease expired; ${cases} back in the queue`);
  } catch (error) {
    log.write({ agent: "supervisor", event: "lease.check_failed", detail: errorText(error) });
  }
}
