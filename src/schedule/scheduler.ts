import { existsSync } from "node:fs";
import { errorText, sleep } from "../cli/output.js";
import { CONTROL_POLL_MS } from "../constants.js";
import { markRequest, pendingRequests, type RestartFromRequest, type RunNowRequest } from "../control/requests.js";
import { RestartRefused, restartCase } from "../control/restart.js";
import { NightLog } from "../log/night-log.js";
import type { Paths } from "../paths.js";
import { CaseQueue } from "../queue/case-queue.js";
import { getCase, openReadModel, project } from "../store/read-model.js";
import { caseFromFixture, fixtureDir, hasFixture, loadFixture } from "../replay/fixture.js";
import type { Config, WorkspaceConfig } from "../schemas/config.js";
import { secret } from "../config/secrets.js";
import { LiveGithub } from "../tools/github-live.js";
import { sonarCloudClient } from "../verify/sonar-cloud.js";
import { liveTick, type PollState } from "./live-tick.js";
import type { GithubReader, SonarReader } from "./sources.js";

export interface SchedulerOptions {
  readonly paths: Paths;
  readonly config: Config;
  /** `start --live`: also run the nightly schedule and GitHub/SonarQube polling (secrets already loaded). */
  readonly live?: boolean;
}

/** Live readers for one workspace's case sources, from its secrets (checked at start-up). */
export function liveReaders(config: Config, ws: WorkspaceConfig): { github: GithubReader; sonar?: SonarReader } {
  const github = new LiveGithub({ repo: ws.repos[0]?.github ?? "none/none", token: secret(config, ws.id, "githubToken") });
  const sonarName = ws.secrets["sonarToken"];
  const sonarToken = sonarName === undefined ? undefined : process.env[sonarName];
  return sonarToken === undefined || sonarToken === "" ? { github } : { github, sonar: sonarCloudClient(sonarToken) };
}

/**
 * The scheduler (Watchman): turns control requests into cases on the fair queue. In M1 the case source is
 * `run-now` with a recorded case; with `live`, also the nightly schedule and GitHub/SonarQube polling (M3.5).
 */
export async function runScheduler(options: SchedulerOptions): Promise<void> {
  const { paths, config } = options;
  const queue = new CaseQueue({ workspaces: config.workspaces, databasePath: paths.queue });
  const readModel = openReadModel(paths);
  const ids = config.workspaces.map((w) => w.id);
  let stopping = false;
  const stop = (): void => {
    stopping = true;
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  let pollState: PollState = new Map();
  // One reader per workspace for the scheduler's life: it keeps the ETag cache and the rate-limit state.
  const readerCache = new Map<string, ReturnType<typeof liveReaders>>();
  const readers = (ws: WorkspaceConfig): ReturnType<typeof liveReaders> => {
    const cached = readerCache.get(ws.id) ?? liveReaders(config, ws);
    readerCache.set(ws.id, cached);
    return cached;
  };
  try {
    while (!stopping && !existsSync(paths.stopFile)) {
      for (const ws of config.workspaces) {
        pollWorkspace(paths, queue, ws, () => new Date(), (caseId) => getCase(readModel, ws.id, caseId)?.status);
      }
      if (options.live === true) {
        const tick = await liveTick({ paths, workspaces: config.workspaces, queue, readers, now: new Date(), state: pollState });
        pollState = tick.state;
      }
      // The projector: the night logs into the API's read model.
      project(paths, readModel, ids);
      await sleep(CONTROL_POLL_MS);
    }
  } finally {
    readModel.close();
    queue.close();
  }
}

/**
 * Handle one workspace's pending requests. `statusOf` reads a case's status from the read model (a restart is only
 * for a failed case or one in Needs you). Exported for tests.
 */
export function pollWorkspace(
  paths: Paths,
  queue: CaseQueue,
  ws: WorkspaceConfig,
  now: () => Date = () => new Date(),
  statusOf: (caseId: string) => string | undefined = () => undefined,
): void {
  const log = new NightLog(paths, ws.id);
  for (const pending of pendingRequests(paths, ws.id)) {
    const request = pending.request;
    if (request === undefined) {
      log.write({ agent: "Watchman", event: "control.rejected", detail: pending.error ?? "invalid request" });
      markRequest(pending.file, "rejected");
    } else if (request.type === "restart-from") {
      markRequest(pending.file, restart(paths, queue, log, request, statusOf(request.caseId)));
    } else {
      markRequest(pending.file, runNow(queue, ws, log, request, pending.file, now));
    }
  }
}

function restart(paths: Paths, queue: CaseQueue, log: NightLog, request: RestartFromRequest, status: string | undefined): "done" | "rejected" {
  try {
    restartCase({ paths, queue, log, request, status });
    return "done";
  } catch (error) {
    log.write({ caseId: request.caseId, agent: "Watchman", event: error instanceof RestartRefused ? "control.rejected" : "control.failed", detail: errorText(error) });
    return "rejected";
  }
}

function runNow(queue: CaseQueue, ws: WorkspaceConfig, log: NightLog, request: RunNowRequest, file: string, now: () => Date): "done" | "rejected" {
  if (!ws.repos.some((r) => r.name === request.repo) || !hasFixture(ws.id, request.repo)) {
    log.write({ agent: "Watchman", event: "control.rejected", detail: `no repo or recorded case named ${request.repo}` });
    return "rejected";
  }
  try {
    const payload = caseFromFixture(ws.id, request.repo, loadFixture(fixtureDir(ws.id, request.repo)), now());
    const { deduped } = queue.enqueue(payload);
    log.write({
      caseId: payload.caseId, agent: "Watchman", event: deduped ? "case.deduped" : "case.enqueued",
      idempotentSkip: deduped, detail: payload.title,
    });
    log.narrate({
      caseId: payload.caseId, agent: "Watchman",
      what: deduped ? `Case ${payload.caseId} is already queued or done` : `Queued case ${payload.caseId}`,
      why: "run-now request; the case id is its fingerprint, so a repeat request never queues it twice",
      source: { type: "file", ref: file },
    });
    return "done";
  } catch (error) {
    log.write({ agent: "Watchman", event: "control.failed", detail: errorText(error) });
    return "rejected";
  }
}
