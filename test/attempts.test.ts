import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_CASE_ATTEMPTS } from "../src/constants.js";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import type { CaseLease } from "../src/queue/case-queue.js";
import type { CaseContext } from "../src/stages/context.js";
import { runStageEpoch, type StageStep } from "../src/stages/stage-epoch.js";
import { applyLine, listCases, openReadModel } from "../src/store/read-model.js";
import { parkSpentCase } from "../src/worker/worker.js";
import { readLog } from "./helpers.js";

const WS = "team-a";
const CASE = "0420a10596f5";
const journals: SqliteOmegaDurableTaskJournalStore[] = [];

afterEach(() => {
  journals.splice(0).forEach((j) => j.close());
});

async function ctx(paths: Paths, resumed: boolean): Promise<CaseContext> {
  const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
  journals.push(journal);
  return { payload: { caseId: CASE, workspaceId: WS, repo: "pet", kind: "test_failure", title: "t", night: "2026-12-21" }, journal, log: new NightLog(paths, WS), resumed } as unknown as CaseContext;
}

describe("a step that failed in an earlier attempt", () => {
  it("runs again in the next attempt; steps that succeeded are not run again, and keep their idempotency key", async () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-att-")));
    const runs: string[] = [];
    const keys: Record<string, string[]> = {};
    let fail = true;
    const steps: StageStep[] = [
      { id: "push", kind: "activity", run: ({ idempotencyKey }) => {
        runs.push("push");
        (keys["push"] ??= []).push(idempotencyKey);
        return { pushed: true };
      } },
      { id: "test-run-1", kind: "activity", run: ({ idempotencyKey }) => {
        runs.push("test-run-1");
        (keys["test-run-1"] ??= []).push(idempotencyKey);
        if (fail) {
          throw new Error("foreign stale lease");
        }
        return { exitCode: 1 };
      } },
    ];
    await expect(runStageEpoch(await ctx(paths, false), "reproduce", steps)).rejects.toThrow(/test-run-1 failed: foreign stale lease/);
    fail = false;
    const second = await runStageEpoch(await ctx(paths, true), "reproduce", steps);
    expect(second.results).toEqual({ push: { pushed: true }, "test-run-1": { exitCode: 1 } });
    expect(runs).toEqual(["push", "test-run-1", "test-run-1"]);
    expect(new Set(keys["test-run-1"]).size).toBe(1);
    // A third run replays everything.
    await runStageEpoch(await ctx(paths, true), "reproduce", steps);
    expect(runs).toHaveLength(3);
    expect(readLog(paths, WS).some((l) => l.event === "step.retried" && l.step === "test-run-1")).toBe(true);
  });
});

function lease(attempts: number, lastError?: string): CaseLease {
  return {
    leaseId: "l1",
    item: { attempts, ...(lastError === undefined ? {} : { lastError }) },
    payload: { caseId: CASE, workspaceId: WS, repo: "pet", kind: "test_failure", title: "t", night: "2026-12-21" },
  } as unknown as CaseLease;
}

describe("attempts run out", () => {
  it("parks the case in Needs you on attempt 4 with its last error, and never re-queues it", () => {
    expect(MAX_CASE_ATTEMPTS).toBe(3);
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-att-")));
    const fails: [string, string, boolean][] = [];
    const queue = { fail: (id: string, error: string, retryable: boolean) => fails.push([id, error, retryable]) };
    const log = new NightLog(paths, WS);
    expect(parkSpentCase(queue, log, lease(2, "x"), "h-w1")).toBe(false);
    expect(fails).toEqual([]);
    expect(parkSpentCase(queue, log, lease(3, "stage reproduce step test-run-1 failed: foreign stale lease"), "h-w1")).toBe(true);
    const reason = "Ran out of attempts (3 of 3). Last error: stage reproduce step test-run-1 failed: foreign stale lease";
    expect(fails).toEqual([["l1", reason, false]]);
    expect(readLog(paths, WS).find((l) => l.event === "case.needs_person")).toMatchObject({ caseId: CASE, detail: reason });
  });

  it("lists the parked case under Needs you in the API's read model, with that error", () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-att-")));
    const db = openReadModel(paths);
    const line = (event: string, detail: string) => ({
      ts: "2026-12-21T22:00:00.000Z", ws: WS, night: "2026-12-21", caseId: CASE, agent: "worker", stage: null, step: null,
      event, detail, costUsd: 0, idempotentSkip: false, resumed: false,
    });
    applyLine(db, line("case.enqueued", "CI red on night-integration: build"));
    applyLine(db, line("case.needs_person", "Ran out of attempts (3 of 3). Last error: boom"));
    expect(listCases(db, WS)[0]).toMatchObject({ caseId: CASE, status: "needs_person", needsYou: "Ran out of attempts (3 of 3). Last error: boom" });
    db.close();
  });
});
