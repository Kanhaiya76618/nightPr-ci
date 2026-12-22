import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWorkQueue, SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import { pendingRequests, writeRestartFrom } from "../src/control/requests.js";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { CaseQueue } from "../src/queue/case-queue.js";
import { caseFromFixture, fixtureDir, loadFixture } from "../src/replay/fixture.js";
import { pollWorkspace } from "../src/schedule/scheduler.js";
import type { CasePayload } from "../src/schemas/case.js";
import { ConfigSchema, type WorkspaceConfig } from "../src/schemas/config.js";
import { applyLine, getCase, openReadModel } from "../src/store/read-model.js";
import { ReplayGithub, duplicateEffects, readEffects } from "../src/tools/replay-github.js";
import { loadCheckpoint, rewindCheckpoint, saveCheckpoint, type SavedCheckpoint } from "../src/workflow/checkpoint.js";
import { runCase } from "../src/workflow/run-case.js";
import { readLog } from "./helpers.js";

const WS = "petclinic-team";
const REPO = "petclinic-night";
const config = ConfigSchema.parse({
  workspaces: [
    { id: WS, repos: [{ name: REPO, github: "o/petclinic" }] },
    { id: "team-b", repos: [{ name: "other", github: "o/other" }] },
  ],
});
const ws = config.workspaces[0] as WorkspaceConfig;
const journals: SqliteOmegaDurableTaskJournalStore[] = [];

afterEach(() => {
  journals.splice(0).forEach((j) => j.close());
});

function setup(): { paths: Paths; queue: CaseQueue; payload: CasePayload } {
  const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-restart-")));
  const queue = new CaseQueue({ workspaces: config.workspaces, queue: createWorkQueue({}) });
  return { paths, queue, payload: caseFromFixture(WS, REPO, loadFixture(fixtureDir(WS, REPO)), new Date()) };
}

/** A checkpoint saved after Screen: the next stage is Reproduce. */
function checkpointAfterScreen(payload: CasePayload): SavedCheckpoint {
  const step = (nodeId: string, superstep: number) => ({ nodeId, kind: "tool", status: "succeeded", superstep });
  return {
    workspaceId: payload.workspaceId, caseId: payload.caseId, workflowRunId: "run-1",
    checkpoint: {
      id: "cp", phase: "after_superstep", superstep: 2, createdAt: "2026-12-21T00:00:00Z",
      completedNodeIds: ["input", "trigger", "screen"], scheduledNodeIds: ["input", "trigger", "screen"],
      matchedEdgeIds: ["input-trigger", "trigger-screen", "screen-reproduce"], nextNodeIds: ["reproduce"],
      state: { input: {}, nodes: { input: {}, trigger: {}, screen: {} }, steps: [step("input", 0), step("trigger", 1), step("screen", 2)] },
    },
  } as unknown as SavedCheckpoint;
}

/** Lease the case and park it in Needs you (failed, not retryable), as the worker does after its last attempt. */
function park(queue: CaseQueue, payload: CasePayload): void {
  queue.enqueue(payload);
  const lease = queue.leaseNext("h-w1");
  queue.fail(lease?.leaseId ?? "", "Ran out of attempts (3 of 3). Last error: boom", false);
}

const done = (paths: Paths, id: string): string[] => readdirSync(paths.controlDir(id)).map((f) => f.slice(f.indexOf(".json")));

describe("restart-from control requests", () => {
  it("are validated: a case id, a known stage and the workspace", () => {
    const { paths, payload } = setup();
    writeRestartFrom(paths, WS, payload.caseId, "reproduce", new Date(1_000));
    expect(pendingRequests(paths, WS)[0]?.request).toEqual({
      type: "restart-from", workspaceId: WS, caseId: payload.caseId, stage: "reproduce", requestedAt: new Date(1_000).toISOString(),
    });
    expect(() => writeRestartFrom(paths, WS, "not-a-case", "reproduce")).toThrow();
    expect(() => writeRestartFrom(paths, WS, payload.caseId, "dance" as "reproduce")).toThrow();
  });
});

describe("the scheduler restarts a case", () => {
  it("re-queues a Needs-you case from the chosen stage, with its attempts reset", () => {
    const { paths, queue, payload } = setup();
    park(queue, payload);
    saveCheckpoint(paths.checkpoint(WS, payload.caseId), checkpointAfterScreen(payload));
    writeRestartFrom(paths, WS, payload.caseId, "reproduce");
    pollWorkspace(paths, queue, ws, () => new Date(), () => "needs_person");
    expect(done(paths, WS)).toEqual([".json.done"]);
    const items = queue.itemsFor(WS, payload.caseId);
    const fresh = items.find((i) => i.state === "queued");
    expect(fresh).toMatchObject({ attempts: 0, payload: { caseId: payload.caseId, restart: { fromStage: "reproduce", count: 1 } } });
    expect(readLog(paths, WS).find((l) => l.event === "case.restarted")).toMatchObject({ caseId: payload.caseId, stage: "reproduce" });
    expect(loadCheckpoint(paths.checkpoint(WS, payload.caseId))?.checkpoint.nextNodeIds).toEqual(["reproduce"]);
    // The worker leases the restarted case (its attempts start again), not a parked one.
    expect(queue.leaseNext("h-w1")?.payload.restart).toEqual({ fromStage: "reproduce", count: 1 });
  });

  it("re-queues a finished case (it passed, or ended report-only): case.restarted names the previous outcome", () => {
    const { paths, queue, payload } = setup();
    queue.enqueue(payload);
    queue.complete(queue.leaseNext("h-w1")?.leaseId ?? "", { ok: true });
    saveCheckpoint(paths.checkpoint(WS, payload.caseId), checkpointAfterScreen(payload));
    writeRestartFrom(paths, WS, payload.caseId, "reproduce");
    pollWorkspace(paths, queue, ws, () => new Date(), () => "done");
    expect(done(paths, WS)).toEqual([".json.done"]);
    expect(queue.itemsFor(WS, payload.caseId).find((i) => i.state === "queued"))
      .toMatchObject({ attempts: 0, payload: { restart: { fromStage: "reproduce", count: 1 } } });
    expect(readLog(paths, WS).find((l) => l.event === "case.restarted")?.detail).toMatch(/previous outcome: done/);
    expect(loadCheckpoint(paths.checkpoint(WS, payload.caseId))?.checkpoint.nextNodeIds).toEqual(["reproduce"]);
  });

  it("refuses a queued case twice over: a second restart while the first is waiting", () => {
    const { paths, queue, payload } = setup();
    queue.enqueue(payload);
    writeRestartFrom(paths, WS, payload.caseId, "reproduce");
    pollWorkspace(paths, queue, ws, () => new Date(), () => "pending");
    expect(done(paths, WS)).toEqual([".json.rejected"]);
    expect(readLog(paths, WS).find((l) => l.event === "control.rejected")?.detail).toMatch(/already waiting to run/);
    expect(queue.itemsFor(WS, payload.caseId)).toHaveLength(1);
  });

  it("refuses a running case and another workspace's case", () => {
    const { paths, queue, payload } = setup();
    queue.enqueue(payload);
    queue.leaseNext("h-w1");
    writeRestartFrom(paths, WS, payload.caseId, "reproduce");
    pollWorkspace(paths, queue, ws, () => new Date(), () => "running");
    const other = caseFromFixture("team-b", "other", loadFixture(fixtureDir(WS, REPO)), new Date());
    writeRestartFrom(paths, WS, other.caseId, "reproduce", new Date(Date.now() + 1_000));
    pollWorkspace(paths, queue, ws, () => new Date(), () => undefined);
    expect(done(paths, WS)).toEqual([".json.rejected", ".json.rejected"]);
    const rejected = readLog(paths, WS).filter((l) => l.event === "control.rejected").map((l) => l.detail);
    expect(rejected[0]).toMatch(/is running/);
    expect(rejected[1]).toMatch(new RegExp(`no case ${other.caseId} in ${WS}`));
    expect(queue.itemsFor(WS, payload.caseId)).toHaveLength(1);
  });

  it("refuses a stage the case never reached, and changes nothing", () => {
    const { paths, queue, payload } = setup();
    park(queue, payload);
    saveCheckpoint(paths.checkpoint(WS, payload.caseId), checkpointAfterScreen(payload));
    writeRestartFrom(paths, WS, payload.caseId, "verify");
    pollWorkspace(paths, queue, ws, () => new Date(), () => "needs_person");
    expect(readLog(paths, WS).find((l) => l.event === "control.rejected")?.detail).toMatch(/never reached Verify/);
    expect(queue.itemsFor(WS, payload.caseId).every((i) => i.state === "failed")).toBe(true);
  });
});

describe("rewinding a checkpoint", () => {
  it("keeps the stages before the chosen one and runs it next; Trigger starts over", () => {
    const { payload } = setup();
    const saved = checkpointAfterScreen(payload);
    const back = rewindCheckpoint(saved, "screen");
    expect(back?.checkpoint).toMatchObject({
      superstep: 1, completedNodeIds: ["input", "trigger"], nextNodeIds: ["screen"], matchedEdgeIds: ["input-trigger", "trigger-screen"],
    });
    expect(Object.keys((back?.checkpoint.state["nodes"] ?? {}) as object)).toEqual(["input", "trigger"]);
    expect(rewindCheckpoint(saved, "trigger")).toBeUndefined();
    expect(() => rewindCheckpoint(saved, "deliver")).toThrow(/never reached Deliver/);
  });
});

describe("a restarted case does no side effect twice", () => {
  it("restarts a completed case from Reproduce through the queue: the PR, push, comment and label stay once", async () => {
    const { paths, queue, payload } = setup();
    const deps = async () => {
      const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
      journals.push(journal);
      const github = new ReplayGithub({ file: paths.replayGithub(WS), workspaceId: WS, latencyMs: 0 });
      return { paths, journal, github, log: new NightLog(paths, WS), fixture: loadFixture(fixtureDir(WS, REPO)) };
    };
    queue.enqueue(payload);
    const first = queue.leaseNext("h-w1");
    expect((await runCase(first?.payload ?? payload, await deps())).status).toBe("succeeded");
    queue.complete(first?.leaseId ?? "", { ok: true });
    writeRestartFrom(paths, WS, payload.caseId, "reproduce");
    pollWorkspace(paths, queue, ws, () => new Date(), () => "done");
    const again = queue.leaseNext("h-w1");
    expect(again?.payload.restart).toEqual({ fromStage: "reproduce", count: 1 });
    expect((await runCase(again?.payload ?? payload, await deps())).status).toBe("succeeded");
    expect(duplicateEffects(readEffects(paths.replayGithub(WS)))).toEqual([]);
    const started = readLog(paths, WS).filter((l) => l.event === "stage.started").map((l) => l.stage);
    expect(started.filter((s) => s === "screen")).toHaveLength(1);
    expect(started.filter((s) => s === "reproduce")).toHaveLength(2);
  });

  it("restarts a finished case from Verify: Verify and Deliver run again, each GitHub effect stays once", async () => {
    const { paths, payload } = setup();
    const deps = async () => {
      const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
      journals.push(journal);
      const github = new ReplayGithub({ file: paths.replayGithub(WS), workspaceId: WS, latencyMs: 0 });
      return { paths, journal, github, log: new NightLog(paths, WS), fixture: loadFixture(fixtureDir(WS, REPO)) };
    };
    expect((await runCase(payload, await deps())).status).toBe("succeeded");
    const file = paths.checkpoint(WS, payload.caseId);
    const back = rewindCheckpoint(loadCheckpoint(file) as SavedCheckpoint, "verify");
    saveCheckpoint(file, back as SavedCheckpoint);
    const outcome = await runCase({ ...payload, restart: { fromStage: "verify", count: 1 } }, await deps());
    expect(outcome.status).toBe("succeeded");
    const effects = readEffects(paths.replayGithub(WS));
    expect(duplicateEffects(effects)).toEqual([]);
    expect(effects.map((e) => e.kind).sort((a, b) => a.localeCompare(b))).toEqual(["comment", "label", "merge", "pr", "pr-body", "push"]);
    const started = readLog(paths, WS).filter((l) => l.event === "stage.started").map((l) => l.stage);
    expect(started.filter((s) => s === "trigger")).toHaveLength(1);
    expect(started.filter((s) => s === "verify")).toHaveLength(2);
    const ran = readLog(paths, WS).filter((l) => l.event === "step.started" && l.stage === "verify" && l.step === "test-run-1");
    expect(ran).toHaveLength(2);
  });
});

describe("the read model after a restart", () => {
  it("takes the case out of Needs you and marks the chosen stage and every later one to run again", () => {
    const { paths, payload } = setup();
    const db = openReadModel(paths);
    const line = (event: string, over: { stage?: string | null; detail?: string } = {}) => ({
      ts: "2026-12-21T22:00:00.000Z", ws: WS, night: "2026-12-21", caseId: payload.caseId, agent: "worker", stage: null, step: null,
      event, detail: "", costUsd: 0, idempotentSkip: false, resumed: false, ...over,
    });
    applyLine(db, line("case.enqueued", { detail: "CI red" }));
    for (const stage of ["trigger", "screen"]) {
      applyLine(db, line("stage.finished", { stage, detail: "done" }));
    }
    applyLine(db, line("stage.failed", { stage: "reproduce", detail: "boom" }));
    applyLine(db, line("case.needs_person", { detail: "Ran out of attempts (3 of 3). Last error: boom" }));
    applyLine(db, line("case.restarted", { stage: "reproduce", detail: "restart from Reproduce" }));
    const c = getCase(db, WS, payload.caseId);
    expect(c?.status).toBe("pending");
    expect(c?.needsYou).toBeUndefined();
    expect(c?.stages.map((s) => s.status)).toEqual(["done", "done", "pending", "pending", "pending", "pending", "pending"]);
    db.close();
    expect(existsSync(paths.readModel)).toBe(true);
  });
});
