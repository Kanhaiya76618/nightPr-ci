import { createWorkQueue } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { LEASE_VISIBILITY_MS } from "../src/constants.js";
import { CaseQueue } from "../src/queue/case-queue.js";
import { chooseLease, type WorkspaceLoad } from "../src/queue/fairness.js";
import type { CasePayload } from "../src/schemas/case.js";

function load(workspaceId: string, over: Partial<WorkspaceLoad> = {}): WorkspaceLoad {
  return { workspaceId, queued: 1, active: 0, cap: 2, weight: 1, oldestEnqueueAt: 0, ...over };
}

function payload(workspaceId: string, n: number): CasePayload {
  return {
    caseId: n.toString(16).padStart(12, "0"),
    workspaceId,
    repo: "repo",
    kind: "test_failure",
    title: `case ${n}`,
    night: "2026-12-19",
  };
}

function makeQueue(workspaces: { id: string; weight: number; maxConcurrentCases: number }[]) {
  let t = 1_000;
  const now = () => t;
  const queue = new CaseQueue({
    workspaces,
    now,
    queue: createWorkQueue({
      leaseVisibilityMs: LEASE_VISIBILITY_MS,
      tenantWeights: Object.fromEntries(workspaces.map((w) => [w.id, w.weight])),
      now,
    }),
  });
  return { queue, advance: (ms: number) => (t += ms), tick: () => (t += 1) };
}

describe("chooseLease", () => {
  it("leaves the choice to Omega when nobody with work is at a cap", () => {
    expect(chooseLease([load("a"), load("b")])).toEqual({ mode: "any" });
  });

  it("returns none when there is no work or every workspace with work is at its cap", () => {
    expect(chooseLease([load("a", { queued: 0 })])).toEqual({ mode: "none" });
    expect(chooseLease([load("a", { active: 2 }), load("b", { queued: 0 })])).toEqual({ mode: "none" });
  });

  it("skips a capped workspace and picks the lowest share, then the oldest", () => {
    const loads = [load("a", { active: 2 }), load("b", { active: 1, weight: 1 }), load("c", { active: 1, weight: 2, oldestEnqueueAt: 5 })];
    expect(chooseLease(loads)).toEqual({ mode: "workspace", workspaceId: "c" });
    const tie = [load("a", { active: 2 }), load("b", { oldestEnqueueAt: 9 }), load("c", { oldestEnqueueAt: 3 })];
    expect(chooseLease(tie)).toEqual({ mode: "workspace", workspaceId: "c" });
  });
});

describe("CaseQueue fairness and caps", () => {
  it("deduplicates a case per workspace, not across workspaces", () => {
    const { queue } = makeQueue([{ id: "a", weight: 1, maxConcurrentCases: 2 }, { id: "b", weight: 1, maxConcurrentCases: 2 }]);
    expect(queue.enqueue(payload("a", 1)).deduped).toBe(false);
    expect(queue.enqueue(payload("a", 1)).deduped).toBe(true);
    expect(queue.enqueue(payload("b", 1)).deduped).toBe(false);
  });

  it("alternates between equal-weight workspaces even when one has queued more", () => {
    const { queue, tick } = makeQueue([{ id: "a", weight: 1, maxConcurrentCases: 4 }, { id: "b", weight: 1, maxConcurrentCases: 4 }]);
    for (let i = 1; i <= 4; i++) {
      queue.enqueue(payload("a", i));
      tick();
    }
    queue.enqueue(payload("b", 10));
    tick();
    queue.enqueue(payload("b", 11));
    const order = [1, 2, 3, 4].map((i) => queue.leaseNext(`h-w${i}`)?.payload.workspaceId);
    expect(order.filter((w) => w === "a")).toHaveLength(2);
    expect(order.filter((w) => w === "b")).toHaveLength(2);
  });

  it("gives a workspace at its cap no new lease, and the next one after a case settles", () => {
    const { queue } = makeQueue([{ id: "a", weight: 1, maxConcurrentCases: 1 }, { id: "b", weight: 1, maxConcurrentCases: 2 }]);
    queue.enqueue(payload("a", 1));
    queue.enqueue(payload("a", 2));
    const first = queue.leaseNext("h-w1");
    expect(first?.payload.workspaceId).toBe("a");
    expect(queue.leaseNext("h-w2")).toBeUndefined();
    queue.enqueue(payload("b", 3));
    expect(queue.leaseNext("h-w2")?.payload.workspaceId).toBe("b");
    queue.complete(first!.leaseId, { caseId: first!.payload.caseId });
    expect(queue.leaseNext("h-w3")?.payload.caseId).toBe(payload("a", 2).caseId);
  });

  it("weights shares: weight 2 gets two leases for each one of weight 1", () => {
    const { queue, tick } = makeQueue([{ id: "heavy", weight: 2, maxConcurrentCases: 8 }, { id: "light", weight: 1, maxConcurrentCases: 8 }]);
    for (let i = 1; i <= 6; i++) {
      queue.enqueue(payload("heavy", i));
      queue.enqueue(payload("light", 100 + i));
      tick();
    }
    const got = [1, 2, 3, 4, 5, 6].map((i) => queue.leaseNext(`h-w${i}`)?.payload.workspaceId);
    expect(got.filter((w) => w === "heavy")).toHaveLength(4);
    expect(got.filter((w) => w === "light")).toHaveLength(2);
  });

  it("returns a dead worker's case only after the lease window, and reports who held it", () => {
    const { queue, advance } = makeQueue([{ id: "a", weight: 1, maxConcurrentCases: 2 }]);
    queue.enqueue(payload("a", 1));
    expect(queue.leaseNext("h-w1")).toBeDefined();
    expect(queue.leasesHeldBy(["h-w1"])).toHaveLength(1);
    expect(queue.leaseNext("h-w1")).toBeUndefined();
    advance(LEASE_VISIBILITY_MS + 1);
    expect(queue.leasesHeldBy(["h-w1"])).toHaveLength(0);
    expect(queue.leaseNext("h-w1")?.payload.caseId).toBe(payload("a", 1).caseId);
  });

  it("re-leases an expired case even while a workspace is near its cap", () => {
    const { queue, advance } = makeQueue([{ id: "a", weight: 1, maxConcurrentCases: 1 }, { id: "b", weight: 1, maxConcurrentCases: 1 }]);
    queue.enqueue(payload("a", 1));
    expect(queue.leaseNext("h-w1")).toBeDefined();
    advance(LEASE_VISIBILITY_MS + 1);
    expect(queue.leaseNext("h-w2")?.payload.caseId).toBe(payload("a", 1).caseId);
  });
});
