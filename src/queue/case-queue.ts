import {
  createWorkQueue,
  createWorkQueueSqliteEventStore,
  type LeasedWork,
  type WorkQueue,
  type WorkQueueItem,
  type WorkQueueItemPriority,
} from "@future-agi/omega-core";
import { CASE_MAX_ATTEMPTS, CASE_RETRY_MS, LEASE_VISIBILITY_MS } from "../constants.js";
import { CasePayloadSchema, type CasePayload } from "../schemas/case.js";
import type { WorkspaceConfig } from "../schemas/config.js";
import { CaseGuard, type GuardState } from "./case-guard.js";
import { chooseLease, type WorkspaceLoad } from "./fairness.js";

export const CASE_KIND = "case";

export interface CaseLease {
  readonly leaseId: string;
  readonly item: WorkQueueItem;
  readonly payload: CasePayload;
}

export interface CaseQueueOptions {
  readonly workspaces: readonly Pick<WorkspaceConfig, "id" | "weight" | "maxConcurrentCases">[];
  /** SQLite file (`state/queue.sqlite`), or a ready queue for tests. */
  readonly databasePath?: string;
  readonly queue?: WorkQueue;
  readonly now?: () => number;
}

/**
 * The case queue: Omega's work queue on SQLite with `tenantId = workspaceId` and
 * `idempotencyKey = caseId`, a 15 s lease window, and per-workspace concurrency caps.
 */
export class CaseQueue {
  private readonly queue: WorkQueue;
  private readonly now: () => number;
  private readonly workspaces: CaseQueueOptions["workspaces"];
  private readonly guard: CaseGuard;

  constructor(options: CaseQueueOptions) {
    this.now = options.now ?? Date.now;
    this.workspaces = options.workspaces;
    this.guard = new CaseGuard(options.databasePath, this.now);
    this.queue = options.queue ?? createWorkQueue({
      ...(options.databasePath === undefined
        ? {}
        : { eventStore: createWorkQueueSqliteEventStore({ databasePath: options.databasePath }) }),
      leaseVisibilityMs: LEASE_VISIBILITY_MS,
      tenantWeights: Object.fromEntries(options.workspaces.map((w) => [w.id, w.weight])),
      now: this.now,
    });
  }

  /**
   * Enqueue a case, at most one queued-or-leased entry per (workspace, case), claimed in queue.sqlite. A case that
   * is queued, running, parked (Needs you) or done is not enqueued again: the call is a no-op that says which.
   * `restart` (restart-from) may reopen a parked or done case, never a queued or running one.
   */
  enqueue(payload: CasePayload, priority: WorkQueueItemPriority = "normal", mode: "new" | "restart" = "new"): EnqueueResult {
    const valid = CasePayloadSchema.parse(payload);
    const { workspaceId: ws, caseId } = valid;
    const latest = this.reconcile(ws, caseId);
    const won = mode === "restart" ? this.guard.reopen(ws, caseId) || this.guard.claim(ws, caseId) : this.guard.claim(ws, caseId);
    if (!won) {
      return { deduped: true, status: this.statusOf(ws, caseId, latest), ...(latest === undefined ? {} : { item: latest }) };
    }
    try {
      const r = this.queue.enqueue({
        tenantId: ws, idempotencyKey: queueKey(valid), kind: CASE_KIND, priority, maxAttempts: CASE_MAX_ATTEMPTS, payload: valid,
      });
      if (r.deduped) {
        this.guard.set(ws, caseId, guardOf(r.item.state));
      }
      return { deduped: r.deduped, status: r.deduped ? liveStatus(r.item.state) : "enqueued", item: r.item };
    } catch (error) {
      this.guard.release(ws, caseId);
      throw error;
    }
  }

  /**
   * Bring the case's guard row in line with its queue items (cases queued before the guard existed, or a worker
   * that died before it settled). A fresh claim whose item is not written yet is left alone for CLAIM_GRACE_MS.
   */
  private reconcile(ws: string, caseId: string): WorkQueueItem | undefined {
    const latest = this.itemsFor(ws, caseId).at(-1);
    if (latest === undefined) {
      return undefined;
    }
    const actual = guardOf(latest.state);
    const row = this.guard.get(ws, caseId);
    const settled = row !== undefined && row.state === "active" && actual !== "active" && this.now() - row.updatedAt > CLAIM_GRACE_MS;
    if (row === undefined || settled || (actual === "active" && row.state !== "active")) {
      this.guard.set(ws, caseId, actual);
    }
    return latest;
  }

  private statusOf(ws: string, caseId: string, latest: WorkQueueItem | undefined): EnqueueStatus {
    const row = this.guard.get(ws, caseId);
    if (row?.state === "parked" || row?.state === "done") {
      return row.state;
    }
    return latest === undefined ? "queued" : liveStatus(latest.state);
  }

  /** True while this lease is the case's current one (fencing: only its holder writes the case's state). */
  isCurrentLease(leaseId: string): boolean {
    this.queue.refresh();
    return this.list("leased").some((item) => item.leaseId === leaseId);
  }

  /** Hand a lease back without using an attempt (the case is busy elsewhere); it is leasable again after `retryInMs`. */
  defer(leaseId: string, reason: string, retryInMs: number): WorkQueueItem {
    return this.queue.defer(leaseId, reason, { retryInMs });
  }

  /** Lease the next case this worker may take, honouring every workspace's cap. */
  leaseNext(workerId: string): CaseLease | undefined {
    // Return expired leases (a dead worker's case) to `queued` first, or the cap check would never see them.
    this.queue.expireLeases();
    const choice = chooseLease(this.loads());
    if (choice.mode === "none") {
      return undefined;
    }
    const leased = this.queue.lease(workerId, {
      kind: CASE_KIND,
      ...(choice.mode === "workspace" ? { tenantId: choice.workspaceId } : {}),
    });
    if (leased === undefined) {
      return undefined;
    }
    return this.withinCap(leased) ? toCaseLease(leased) : undefined;
  }

  renew(leaseId: string): WorkQueueItem {
    return this.queue.renewLease(leaseId);
  }

  complete(leaseId: string, result: Record<string, string | number | boolean>): WorkQueueItem {
    return this.settled(this.queue.complete(leaseId, { result }));
  }

  fail(leaseId: string, error: string, retryable: boolean): WorkQueueItem {
    return this.settled(this.queue.fail(leaseId, error, { retryable, retryInMs: CASE_RETRY_MS }));
  }

  /** A settled item frees or parks its case's guard row (done, or Needs you); a retried one stays active. */
  private settled(item: WorkQueueItem): WorkQueueItem {
    if (item.tenantId !== undefined) {
      this.guard.set(item.tenantId, caseIdOf(item), guardOf(item.state));
    }
    return item;
  }

  /** Live leases whose last holder is one of these worker ids (used by the supervisor at start). */
  leasesHeldBy(workerIds: readonly string[]): { caseId: string; workspaceId: string; expiresAt: number }[] {
    this.queue.refresh();
    const holder = new Map<string, string>();
    for (const event of this.queue.listEvents()) {
      if (event.type === "leased" && event.workerId !== undefined) {
        holder.set(event.itemId, event.workerId);
      }
    }
    return this.activeLeases()
      .filter((item) => workerIds.includes(holder.get(item.id) ?? ""))
      .map((item) => ({
        caseId: caseIdOf(item),
        workspaceId: item.tenantId ?? "",
        expiresAt: item.leaseExpiresAt ?? 0,
      }));
  }

  /** Every queue item of one case in one workspace (the first run and each restart), oldest first. */
  itemsFor(workspaceId: string, caseId: string): readonly WorkQueueItem[] {
    this.queue.refresh();
    return this.list().filter((item) => item.tenantId === workspaceId && caseIdOf(item) === caseId).sort((a, b) => a.enqueueAt - b.enqueueAt);
  }

  /** Items of this kind; reads catch up first, since workers in other processes append to the same log. */
  list(state?: WorkQueueItem["state"]): readonly WorkQueueItem[] {
    this.queue.refresh();
    return this.queue.list({ kind: CASE_KIND, ...(state === undefined ? {} : { state }) });
  }

  close(): void {
    this.queue.close?.();
    this.guard.close();
  }

  private activeLeases(): WorkQueueItem[] {
    const now = this.now();
    return this.list("leased").filter((item) => (item.leaseExpiresAt ?? 0) > now);
  }

  private loads(): WorkspaceLoad[] {
    // Other processes append to the same SQLite log; reads catch up first.
    this.queue.refresh();
    const now = this.now();
    const ready = this.list("queued").filter((item) => (item.notBefore ?? 0) <= now);
    const active = this.activeLeases();
    return this.workspaces.map((ws) => {
      const mine = ready.filter((item) => item.tenantId === ws.id);
      return {
        workspaceId: ws.id,
        queued: mine.length,
        active: active.filter((item) => item.tenantId === ws.id).length,
        cap: ws.maxConcurrentCases,
        weight: ws.weight,
        oldestEnqueueAt: Math.min(...mine.map((item) => item.enqueueAt), Number.POSITIVE_INFINITY),
      };
    });
  }

  /** Two workers can race past the cap check; the loser hands its lease straight back. */
  private withinCap(leased: LeasedWork): boolean {
    const ws = this.workspaces.find((w) => w.id === leased.item.tenantId);
    if (ws === undefined) {
      this.queue.fail(leased.leaseId, `unknown workspace ${leased.item.tenantId ?? "(none)"}`, { retryable: false });
      return false;
    }
    const active = this.activeLeases().filter((item) => item.tenantId === ws.id).length;
    if (active <= ws.maxConcurrentCases) {
      return true;
    }
    this.queue.defer(leased.leaseId, "workspace at its concurrency cap", { retryInMs: 1_000 });
    return false;
  }
}

/**
 * The queue key of a case: its id, and for a restart `<id>#restart-<n>`, so a restart is a new item with its own
 * attempt count even when the case's first item is `done` (a done item keeps its key forever).
 */
export function queueKey(payload: CasePayload): string {
  return payload.restart === undefined ? payload.caseId : `${payload.caseId}#restart-${payload.restart.count}`;
}

export function caseIdOf(item: WorkQueueItem): string {
  const id = (item.payload as { caseId?: unknown }).caseId;
  return typeof id === "string" ? id : item.idempotencyKey;
}

export type EnqueueStatus = "enqueued" | "queued" | "running" | "parked" | "done";

export interface EnqueueResult {
  /** True when nothing was added (the case is already queued, running, parked or done). */
  readonly deduped: boolean;
  readonly status: EnqueueStatus;
  readonly item?: WorkQueueItem;
}

/** How long a fresh claim may wait for its queue item before the guard believes the queue instead. */
const CLAIM_GRACE_MS = 30_000;

function guardOf(state: WorkQueueItem["state"]): GuardState {
  if (state === "done") {
    return "done";
  }
  return state === "failed" || state === "dead" ? "parked" : "active";
}

function liveStatus(state: WorkQueueItem["state"]): EnqueueStatus {
  if (state === "leased") {
    return "running";
  }
  return state === "queued" ? "queued" : guardOf(state) === "done" ? "done" : "parked";
}

function toCaseLease(leased: LeasedWork): CaseLease {
  return { leaseId: leased.leaseId, item: leased.item, payload: CasePayloadSchema.parse(leased.item.payload) };
}
