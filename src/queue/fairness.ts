/**
 * Per-workspace concurrency caps on top of Omega's weighted fair queue (SPEC §4.2).
 *
 * Omega's `lease()` already picks by priority, then the tenant with the fewest leases for its weight, then the
 * oldest item. It has no cap, so when some workspace is at its cap we choose the tenant ourselves (same rule,
 * among workspaces under their cap) and pass it as `lease(workerId, { tenantId })`.
 */
export interface WorkspaceLoad {
  readonly workspaceId: string;
  /** Items ready to lease now. */
  readonly queued: number;
  /** Leases that have not expired. */
  readonly active: number;
  readonly cap: number;
  readonly weight: number;
  /** Enqueue time of the oldest ready item (ms). */
  readonly oldestEnqueueAt: number;
}

export type LeaseChoice =
  | { readonly mode: "any" }
  | { readonly mode: "workspace"; readonly workspaceId: string }
  | { readonly mode: "none" };

export function chooseLease(loads: readonly WorkspaceLoad[]): LeaseChoice {
  const waiting = loads.filter((l) => l.queued > 0);
  if (waiting.length === 0) {
    return { mode: "none" };
  }
  const eligible = waiting.filter((l) => l.active < l.cap);
  if (eligible.length === 0) {
    return { mode: "none" };
  }
  if (eligible.length === waiting.length) {
    // Nobody with work is at a cap: let Omega's scheduler decide (it also honours priority).
    return { mode: "any" };
  }
  const best = [...eligible].sort(compareLoads)[0];
  return best === undefined ? { mode: "none" } : { mode: "workspace", workspaceId: best.workspaceId };
}

function compareLoads(a: WorkspaceLoad, b: WorkspaceLoad): number {
  const share = a.active / a.weight - b.active / b.weight;
  if (share !== 0) {
    return share;
  }
  if (a.oldestEnqueueAt !== b.oldestEnqueueAt) {
    return a.oldestEnqueueAt - b.oldestEnqueueAt;
  }
  return a.workspaceId.localeCompare(b.workspaceId);
}
