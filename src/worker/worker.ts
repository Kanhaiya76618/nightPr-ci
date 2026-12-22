import { existsSync } from "node:fs";
import { SqliteOmegaDurableTaskJournalStore, type OmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { errorText, say, sleep } from "../cli/output.js";
import { CASE_BUSY_RETRY_MS, LEASE_RENEW_MS, MAX_CASE_ATTEMPTS, WORKER_POLL_MS } from "../constants.js";
import { FencedNightLog } from "../log/fenced-log.js";
import { LIVE_FOREIGN_LEASE } from "../reproduce/sandbox-recovery.js";
import type { NightLog } from "../log/night-log.js";
import type { Paths } from "../paths.js";
import { CaseQueue, type CaseLease } from "../queue/case-queue.js";
import { loadFixture } from "../replay/fixture.js";
import { learnFromRecording } from "../replay/learn.js";
import type { Config } from "../schemas/config.js";
import { ReplayGithub, type ReplayEffect } from "../tools/replay-github.js";
import { runCase, type CaseOutcome } from "../workflow/run-case.js";
import { realAdapters, runLiveCase } from "../live/live-case.js";
import { enqueueCandidates, type CaseCandidate } from "../schedule/sources.js";
import { dockerBinary, requireDocker } from "../config/docker.js";
import { openLessonStore, recallLessons } from "../memory/lessons.js";
import { dockerReplayPorts } from "../replay/docker-ports.js";
import type { ReplayFixture } from "../replay/fixture.js";
import { replayPorts } from "../replay/ports.js";
import type { CasePayload } from "../schemas/case.js";
import type { CasePorts } from "../stages/context.js";
import { dockerRunner } from "../witness/witness.js";
import { CASE_META_EVENT, leaseMeta, metaDetail } from "../store/case-meta.js";

export interface WorkerOptions {
  readonly paths: Paths;
  readonly config: Config;
  readonly workerId: string;
  /** Replay GitHub's response delay (plug-test sets it so the kill lands inside a call). */
  readonly githubLatencyMs?: number;
  /** `start --live`: cases from the live case sources run on the real adapters (recorded cases still replay). */
  readonly live?: boolean;
}

/** The step each replay GitHub effect belongs to, for the night log. */
const EFFECT_STEP: Readonly<Record<ReplayEffect["kind"], { stage: string; step: string }>> = {
  push: { stage: "verify", step: "push" },
  pr: { stage: "verify", step: "open-draft-pr" },
  "pr-body": { stage: "verify", step: "update-pr-body" },
  comment: { stage: "deliver", step: "comment" },
  label: { stage: "deliver", step: "add-label" },
  issue: { stage: "deliver", step: "open-issue" },
  review: { stage: "deliver", step: "post-review" },
  merge: { stage: "deliver", step: "merge-night-integration" },
};

/**
 * A worker leases one case at a time from the fair queue, renews the lease every 5 s while the case runs,
 * and settles it. SIGTERM (or state/STOP) stops it after the current stage; SIGKILL is safe too.
 */
export async function runWorker(options: WorkerOptions): Promise<void> {
  const { paths, config, workerId } = options;
  const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
  const queue = new CaseQueue({ workspaces: config.workspaces, databasePath: paths.queue });
  const drain = new AbortController();
  const stop = (): void => drain.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    while (!drain.signal.aborted && !existsSync(paths.stopFile)) {
      const lease = queue.leaseNext(workerId);
      if (lease === undefined) {
        await sleep(WORKER_POLL_MS);
        continue;
      }
      await work(options, queue, journal, lease, drain.signal);
    }
  } finally {
    queue.close();
    journal.close();
  }
}

async function work(
  options: WorkerOptions,
  queue: CaseQueue,
  journal: OmegaDurableTaskJournalStore,
  lease: CaseLease,
  drain: AbortSignal,
): Promise<void> {
  const { payload } = lease;
  const log = new FencedNightLog(options.paths, payload.workspaceId, payload.caseId, lease.leaseId, () => queue.isCurrentLease(lease.leaseId));
  if (parkSpentCase(queue, log, lease, options.workerId)) {
    return;
  }
  const lost = new AbortController();
  log.write({ caseId: payload.caseId, agent: options.workerId, event: "case.leased", detail: `attempt ${lease.item.attempts + 1}` });
  log.write({ caseId: payload.caseId, agent: options.workerId, event: CASE_META_EVENT, detail: metaDetail(leaseMeta(payload, options.config, lease.item.attempts + 1)) });
  const heartbeat = setInterval(() => {
    try {
      queue.renew(lease.leaseId);
    } catch (error) {
      log.write({ caseId: payload.caseId, agent: options.workerId, event: "lease.lost", detail: errorText(error) });
      lost.abort();
    }
  }, LEASE_RENEW_MS);
  let outcome: CaseOutcome;
  try {
    const tz = options.config.workspaces.find((w) => w.id === payload.workspaceId)?.schedule?.tz ?? "UTC";
    const enqueue = (c: readonly CaseCandidate[]) => enqueueCandidates(queue, log, c, new Date(), tz);
    outcome = await runLeased(options, journal, log, lease, AbortSignal.any([drain, lost.signal]), enqueue);
  } catch (error) {
    outcome = { status: "failed", error: errorText(error) };
  } finally {
    clearInterval(heartbeat);
  }
  if (!lost.signal.aborted) {
    settle(queue, log, lease, outcome, options.workerId);
  }
}

async function runLeased(
  options: WorkerOptions,
  journal: OmegaDurableTaskJournalStore,
  log: NightLog,
  lease: CaseLease,
  signal: AbortSignal,
  enqueue: (c: readonly CaseCandidate[]) => { enqueued: number; deduped: number },
): Promise<CaseOutcome> {
  const { payload } = lease;
  if (payload.replayDir === undefined) {
    if (options.live === true) {
      return runLiveCase(payload, { paths: options.paths, config: options.config, journal, log, adapters: realAdapters(), env: process.env, drain: signal, announce: say, enqueue });
    }
    const error = "live cases run only under nightcrawler start --live";
    log.write({ caseId: payload.caseId, agent: "Watchman", stage: "trigger", event: "case.needs_person", detail: error });
    return { status: "failed", error, retryable: false };
  }
  const github = new ReplayGithub({
    file: options.paths.replayGithub(payload.workspaceId),
    workspaceId: payload.workspaceId,
    latencyMs: options.githubLatencyMs ?? 0,
    onEffect: (effect) => {
      const where = EFFECT_STEP[effect.kind];
      log.write({ caseId: payload.caseId, agent: "Courier", ...where, event: "github.effect", detail: `${effect.kind} ${effect.key}` });
    },
  });
  const dir = payload.replayDir;
  await learnFromRecording({ dir, paths: options.paths, journal, log, workspaceId: payload.workspaceId, repo: payload.repo });
  const fixture = loadFixture(payload.replayDir);
  const ports = plugSandboxPorts(options.paths, payload, log, fixture);
  return runCase(payload, {
    paths: options.paths,
    journal,
    github,
    log,
    fixture,
    ...(ports === undefined ? {} : { ports }),
    drain: signal,
    announce: say,
  });
}

/** `plug-test --docker` sets NC_PLUG_SANDBOX_IMAGE: Reproduce then runs in the real DockerSandbox. */
function plugSandboxPorts(paths: Paths, payload: CasePayload, log: NightLog, fixture: ReplayFixture): CasePorts | undefined {
  const image = process.env["NC_PLUG_SANDBOX_IMAGE"];
  if (image === undefined || image === "") {
    return undefined;
  }
  const dockerPath = requireDocker(dockerBinary());
  const base: CasePorts = {
    ...replayPorts(fixture),
    recallLessons: (query: string) => recallLessons(openLessonStore(paths, payload.workspaceId, payload.repo), query),
  };
  return dockerReplayPorts({ base, paths, payload, log, image, dockerPath, docker: dockerRunner(dockerPath) });
}

/**
 * A case past MAX_CASE_ATTEMPTS is not run again: it goes to Needs you with its last error, and its queue item is
 * failed as not retryable, so it is never re-queued (a new enqueue of the same case id is a no-op).
 */
export function parkSpentCase(queue: { fail(leaseId: string, error: string, retryable: boolean): unknown }, log: NightLog, lease: CaseLease, workerId: string): boolean {
  if (lease.item.attempts < MAX_CASE_ATTEMPTS) {
    return false;
  }
  const last = lease.item.lastError ?? "no error was recorded";
  const reason = `Ran out of attempts (${MAX_CASE_ATTEMPTS} of ${MAX_CASE_ATTEMPTS}). Last error: ${last}`;
  log.write({ caseId: lease.payload.caseId, agent: workerId, event: "case.needs_person", detail: reason });
  try {
    queue.fail(lease.leaseId, reason, false);
  } catch (error) {
    log.write({ caseId: lease.payload.caseId, agent: workerId, event: "lease.settle_failed", detail: errorText(error) });
  }
  return true;
}

/**
 * Settle the lease. A case busy on another worker (a live foreign sandbox lease) is handed back with `defer`, which
 * uses no attempt, and its state is not touched. Exported for tests.
 */
export function settle(queue: CaseQueue, log: NightLog, lease: CaseLease, outcome: CaseOutcome, workerId: string): void {
  const caseId = lease.payload.caseId;
  try {
    if ((log instanceof FencedNightLog && log.busy) || (outcome.error ?? "").includes(LIVE_FOREIGN_LEASE)) {
      queue.defer(lease.leaseId, "case busy on another worker", CASE_BUSY_RETRY_MS);
      log.write({ caseId, agent: workerId, event: "case.busy", detail: `case busy on another worker; lease handed back, no attempt used: ${outcome.error ?? ""}` });
    } else if (outcome.status === "succeeded") {
      queue.complete(lease.leaseId, { caseId });
      say(`case ${caseId} (${lease.payload.workspaceId}) finished`);
    } else if (outcome.status === "stopped") {
      queue.fail(lease.leaseId, "stopped by nightcrawler stop", true);
    } else {
      queue.fail(lease.leaseId, outcome.error ?? "failed", outcome.retryable ?? true);
    }
  } catch (error) {
    // The lease may have expired meanwhile; the queue then hands the case to the next worker.
    log.write({ caseId, agent: workerId, event: "lease.settle_failed", detail: errorText(error) });
  }
}
