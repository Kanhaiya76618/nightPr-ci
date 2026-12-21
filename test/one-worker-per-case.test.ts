import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWorkQueue } from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import { FencedNightLog } from "../src/log/fenced-log.js";
import { Paths } from "../src/paths.js";
import { CaseQueue } from "../src/queue/case-queue.js";
import type { CasePayload } from "../src/schemas/case.js";
import { applyLine, getCase, openReadModel } from "../src/store/read-model.js";
import { settle } from "../src/worker/worker.js";
import { readLog } from "./helpers.js";

const WS = "team-a";
const CASE = "0420a10596f5";
const workspaces = [{ id: WS, weight: 1, maxConcurrentCases: 2 }];
const payload: CasePayload = { caseId: CASE, workspaceId: WS, repo: "pet", kind: "unknown", title: "CI red on night-integration: build", night: "2026-12-21" };
const queues: CaseQueue[] = [];

afterEach(() => {
  queues.splice(0).forEach((q) => q.close());
});

function shared(): { paths: Paths; scheduler: CaseQueue; w1: CaseQueue; w2: CaseQueue } {
  const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-one-")));
  mkdirSync(paths.state, { recursive: true });
  const open = (): CaseQueue => {
    const q = new CaseQueue({ workspaces, databasePath: paths.queue });
    queues.push(q);
    return q;
  };
  return { paths, scheduler: open(), w1: open(), w2: open() };
}

describe("one queued-or-leased entry per case", () => {
  it("two workers and one case: only one leases it", () => {
    const { scheduler, w1, w2 } = shared();
    expect(scheduler.enqueue(payload).status).toBe("enqueued");
    expect(scheduler.enqueue(payload)).toMatchObject({ deduped: true, status: "queued" });
    const a = w1.leaseNext("w1");
    const b = w2.leaseNext("w2");
    expect([a, b].filter((x) => x !== undefined)).toHaveLength(1);
  });

  it("an enqueue while the case runs, or while it is parked, is a no-op, also under a restart's own queue key", () => {
    const { scheduler, w1, w2 } = shared();
    scheduler.enqueue(payload);
    const lease = w1.leaseNext("w1");
    expect(scheduler.enqueue(payload)).toMatchObject({ deduped: true, status: "running" });
    w1.fail(lease?.leaseId ?? "", "Ran out of attempts", false);
    expect(scheduler.enqueue(payload)).toMatchObject({ deduped: true, status: "parked" });
    const restarted = { ...payload, restart: { fromStage: "reproduce" as const, count: 1 } };
    expect(scheduler.enqueue(restarted, "high", "restart").status).toBe("enqueued");
    // The 11:42 bug: a poll with the plain key while the restart item ran. Now a no-op.
    expect(scheduler.enqueue(payload)).toMatchObject({ deduped: true, status: "queued" });
    expect(scheduler.enqueue(restarted, "high", "restart")).toMatchObject({ deduped: true, status: "queued" });
    w2.leaseNext("w2");
    expect(w1.leaseNext("w1")).toBeUndefined();
    expect(scheduler.list().filter((i) => i.state === "queued" || i.state === "leased")).toHaveLength(1);
  });

  it("keeps working without a database file (tests, in-memory queues)", () => {
    const q = new CaseQueue({ workspaces, queue: createWorkQueue({}) });
    queues.push(q);
    expect(q.enqueue(payload).status).toBe("enqueued");
    expect(q.enqueue(payload).status).toBe("queued");
  });
});

describe("fencing: only the current lease writes case state", () => {
  it("rejects and logs a state write from a worker whose lease is not the current one", () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-fence-")));
    let current = true;
    const log = new FencedNightLog(paths, WS, CASE, "lease-old", () => current);
    log.write({ caseId: CASE, agent: "Reproducer", stage: "reproduce", event: "stage.started" });
    current = false;
    log.write({ caseId: CASE, agent: "worker", event: "case.failed", detail: "boom" });
    log.narrate({ caseId: CASE, agent: "Reproducer", stage: "reproduce", what: "Reproduce: failed", why: "x" });
    log.write({ caseId: CASE, agent: "Reproducer", stage: "reproduce", step: "test-run-1", event: "step.started" });
    const lines = readLog(paths, WS);
    expect(lines.map((l) => l.event)).toEqual(["stage.started", "fence.rejected", "fence.rejected", "step.started"]);
    expect(lines[0]?.lease).toBe("lease-old");
    expect(lines[1]?.detail).toMatch(/lease lease-old is not the case's current lease; case\.failed not written/);
  });

  it("the read model ignores a state line from a stale lease", () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-fence-")));
    const db = openReadModel(paths);
    const line = (event: string, over: Record<string, unknown> = {}) => ({
      ts: "2026-12-21T11:42:00.000Z", ws: WS, night: "2026-12-21", caseId: CASE, agent: "w", stage: null, step: null,
      event, detail: "", costUsd: 0, idempotentSkip: false, resumed: false, ...over,
    });
    applyLine(db, line("case.enqueued", { detail: "CI red" }));
    applyLine(db, line("case.leased", { lease: "L1" }));
    applyLine(db, line("case.leased", { lease: "L2" }));
    applyLine(db, line("stage.started", { stage: "reproduce", lease: "L2" }));
    applyLine(db, line("case.needs_person", { detail: "Ran out of attempts", lease: "L1" }));
    expect(getCase(db, WS, CASE)?.status).toBe("running");
    applyLine(db, line("case.failed", { detail: "boom", lease: "L2" }));
    expect(getCase(db, WS, CASE)?.status).toBe("failed");
    db.close();
  });
});

describe("a live foreign sandbox lease", () => {
  it("does not use an attempt: the worker hands the case back and logs that it is busy elsewhere", () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-busy-")));
    const q = new CaseQueue({ workspaces, queue: createWorkQueue({}) });
    queues.push(q);
    q.enqueue(payload);
    const lease = q.leaseNext("w1");
    if (lease === undefined) {
      throw new Error("no lease");
    }
    const error = "stage reproduce step test-run-1 failed: DockerSandbox source root has a foreign live lease owned by process 86413; cross-process sharing or automatic stale-lease reclamation is unsupported.";
    const log = new FencedNightLog(paths, WS, CASE, lease.leaseId, () => true);
    log.write({ caseId: CASE, agent: "Reproducer", stage: "reproduce", event: "stage.failed", detail: error });
    settle(q, log, lease, { status: "failed", error }, "w1");
    const item = q.list().find((i) => i.state === "queued");
    expect(item?.attempts).toBe(0);
    const events = readLog(paths, WS).map((l) => l.event);
    expect(events).toContain("case.busy");
    expect(events).not.toContain("stage.failed");
    expect(readLog(paths, WS).find((l) => l.event === "case.busy")?.detail).toMatch(/case busy on another worker/);
  });
});
