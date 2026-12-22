import { rmSync } from "node:fs";
import type { WorkQueueItem } from "@future-agi/omega-core";
import type { NightLog } from "../log/night-log.js";
import type { Paths } from "../paths.js";
import type { CaseQueue } from "../queue/case-queue.js";
import { CasePayloadSchema, type CasePayload } from "../schemas/case.js";
import { loadCheckpoint, rewindCheckpoint, saveCheckpoint } from "../workflow/checkpoint.js";
import type { RestartFromRequest } from "./requests.js";

/** A restart the crew refuses (the case is queued, running, unknown, or never reached the stage). */
export class RestartRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RestartRefused";
  }
}

const title = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;
export const RESTART_RULE = "only a case that is not queued or running can restart";

/**
 * Why this case can't restart now, or undefined when it can: failed, waiting in Needs you, or finished (a finished
 * case may have ended on a wrong diagnosis, so a person can run it again).
 */
function refusal(caseId: string, latest: WorkQueueItem, status: string | undefined): string | undefined {
  // The queue is the source of truth: the read model can still say "running" when the last worker's
  // closing event was fenced out as stale (its lease had expired), so a read-model status alone never refuses.
  if (latest.state === "leased" || (status === "running" && latest.state !== "failed" && latest.state !== "done")) {
    return `case ${caseId} is running; ${RESTART_RULE}`;
  }
  if (latest.state === "queued") {
    return `case ${caseId} is already waiting to run again`;
  }
  return undefined;
}

/** How the case ended before this restart, for the case.restarted line (read model first, else the queue). */
function previousOutcome(latest: WorkQueueItem, status: string | undefined): string {
  if (status !== undefined && status !== "pending") {
    return status;
  }
  return latest.state === "done" ? "done" : latest.state;
}

export interface RestartInput {
  readonly paths: Paths;
  readonly queue: CaseQueue;
  readonly log: NightLog;
  readonly request: RestartFromRequest;
  /** The case's status in the read model (`failed`, `needs_person`, `running`, ...), when known. */
  readonly status: string | undefined;
}

/**
 * Restart a failed, Needs-you or finished case from a stage: rewind its checkpoint to just before that stage, journal
 * `case.restarted`, and queue it again as a new item (attempts start at 0). The stage and every later one run in a
 * fresh epoch: failed and earlier-succeeded steps run again, side-effect steps keep their idempotency keys and check
 * before they act, so nothing is done twice. Throws RestartRefused, changing nothing, when it can't.
 */
export function restartCase(input: RestartInput): CasePayload {
  const { paths, queue, log, request } = input;
  const { workspaceId, caseId, stage } = request;
  const items = queue.itemsFor(workspaceId, caseId);
  const latest = items.at(-1);
  if (latest === undefined) {
    throw new RestartRefused(`no case ${caseId} in ${workspaceId}`);
  }
  const why = refusal(caseId, latest, input.status);
  if (why !== undefined) {
    throw new RestartRefused(why);
  }
  const file = paths.checkpoint(workspaceId, caseId);
  const saved = loadCheckpoint(file);
  if (saved === undefined && stage !== "trigger") {
    throw new RestartRefused(`the case never reached ${title(stage)}, so it can't restart there`);
  }
  let rewound;
  try {
    rewound = saved === undefined ? undefined : rewindCheckpoint(saved, stage);
  } catch (error) {
    throw new RestartRefused(error instanceof Error ? error.message : String(error));
  }
  const previous = CasePayloadSchema.parse(latest.payload);
  const payload: CasePayload = { ...previous, restart: { fromStage: stage, count: (previous.restart?.count ?? 0) + 1 } };
  if (rewound === undefined) {
    rmSync(file, { force: true });
  } else {
    saveCheckpoint(file, { ...rewound, restart: { fromStage: stage } });
  }
  // The same one-entry-per-case check as the Watchman's: only a parked or done case reopens.
  const queued = queue.enqueue(payload, "high", "restart");
  if (queued.deduped) {
    throw new RestartRefused(`case ${caseId} is already ${queued.status}; ${RESTART_RULE}`);
  }
  log.write({
    caseId, agent: "Watchman", stage, event: "case.restarted",
    detail: `restart ${payload.restart?.count ?? 1} from ${title(stage)} (previous outcome: ${previousOutcome(latest, input.status)}): `
      + "this stage and every later one run again, attempts start over",
  });
  return payload;
}
