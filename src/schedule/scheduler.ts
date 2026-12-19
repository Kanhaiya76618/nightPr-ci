import { existsSync } from "node:fs";
import { errorText, sleep } from "../cli/output.js";
import { CONTROL_POLL_MS } from "../constants.js";
import { markRequest, pendingRequests } from "../control/requests.js";
import { NightLog } from "../log/night-log.js";
import type { Paths } from "../paths.js";
import { CaseQueue } from "../queue/case-queue.js";
import { openReadModel, project } from "../store/read-model.js";
import { caseFromFixture, fixtureDir, hasFixture, loadFixture } from "../replay/fixture.js";
import type { Config, WorkspaceConfig } from "../schemas/config.js";

export interface SchedulerOptions {
  readonly paths: Paths;
  readonly config: Config;
}

/**
 * The scheduler (Watchman): turns control requests into cases on the fair queue. In M1 the case source is
 * `run-now` with a recorded case; the nightly schedule and GitHub polling arrive in M3.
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
  try {
    while (!stopping && !existsSync(paths.stopFile)) {
      for (const ws of config.workspaces) {
        pollWorkspace(paths, queue, ws);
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

/** Handle one workspace's pending requests. Exported for tests. */
export function pollWorkspace(paths: Paths, queue: CaseQueue, ws: WorkspaceConfig, now: () => Date = () => new Date()): void {
  const log = new NightLog(paths, ws.id);
  for (const pending of pendingRequests(paths, ws.id)) {
    const request = pending.request;
    if (request === undefined) {
      log.write({ agent: "Watchman", event: "control.rejected", detail: pending.error ?? "invalid request" });
      markRequest(pending.file, "rejected");
      continue;
    }
    if (!ws.repos.some((r) => r.name === request.repo) || !hasFixture(ws.id, request.repo)) {
      log.write({ agent: "Watchman", event: "control.rejected", detail: `no repo or recorded case named ${request.repo}` });
      markRequest(pending.file, "rejected");
      continue;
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
        source: { type: "file", ref: pending.file },
      });
      markRequest(pending.file, "done");
    } catch (error) {
      log.write({ agent: "Watchman", event: "control.failed", detail: errorText(error) });
      markRequest(pending.file, "rejected");
    }
  }
}
