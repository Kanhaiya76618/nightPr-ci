import type { Paths } from "../paths.js";
import { LIVE_FOREIGN_LEASE } from "../reproduce/sandbox-recovery.js";
import { NightLog, type LogEntry, type LogLine, type Narration } from "./night-log.js";

/** Events that change what the case is: stage results, the case's end, Needs you. */
const STATE_EVENT = /^(stage\.|case\.(failed|completed|needs_person|live_failed|stopped))/;

export function isStateEvent(event: string, stage: string | undefined): boolean {
  return STATE_EVENT.test(event) || (event === "narrate" && stage !== undefined);
}

/**
 * A worker's night log for one leased case. Every line carries the lease id. A case state write (a stage result, the
 * case's end, Needs you) goes out only while this lease is the case's current one; otherwise it is rejected and a
 * `fence.rejected` line says so. When the case turns out to be busy on another worker (a live foreign sandbox
 * lease), the worker stops writing case state at all: the case is not this worker's to touch.
 */
export class FencedNightLog extends NightLog {
  private busyElsewhere = false;

  constructor(
    paths: Paths,
    workspaceId: string,
    private readonly caseId: string,
    readonly leaseId: string,
    private readonly isCurrent: () => boolean,
    clock?: () => Date,
  ) {
    super(paths, workspaceId, clock);
  }

  /** True once a step failed on a live foreign sandbox lease. */
  get busy(): boolean {
    return this.busyElsewhere;
  }

  override write(entry: LogEntry): LogLine {
    if (entry.caseId === this.caseId && (entry.detail ?? "").includes(LIVE_FOREIGN_LEASE)) {
      this.busyElsewhere = true;
    }
    const fenced = entry.caseId === this.caseId && isStateEvent(entry.event, entry.stage);
    return fenced && !this.mayWrite() ? this.reject(entry.event) : super.write({ ...entry, lease: this.leaseId });
  }

  override narrate(narration: Narration): LogLine {
    const fenced = narration.caseId === this.caseId && narration.stage !== undefined;
    return fenced && !this.mayWrite() ? this.reject("narrate") : super.narrate({ ...narration, lease: this.leaseId });
  }

  /** A worker that may still write case state (also checked before a checkpoint is saved). */
  mayWrite(): boolean {
    return !this.busyElsewhere && this.isCurrent();
  }

  private reject(event: string): LogLine {
    const why = this.busyElsewhere
      ? `case busy on another worker; ${event} not written`
      : `lease ${this.leaseId} is not the case's current lease; ${event} not written`;
    return super.write({ caseId: this.caseId, agent: "worker", event: "fence.rejected", detail: why, lease: this.leaseId });
  }
}
