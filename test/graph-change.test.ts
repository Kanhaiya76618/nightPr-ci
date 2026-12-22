import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWorkQueue, SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import { writeRestartFrom } from "../src/control/requests.js";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { CaseQueue, type CaseLease } from "../src/queue/case-queue.js";
import { caseFromFixture, fixtureDir, loadFixture } from "../src/replay/fixture.js";
import { pollWorkspace } from "../src/schedule/scheduler.js";
import type { StageName } from "../src/schemas/case.js";
import { ConfigSchema } from "../src/schemas/config.js";
import { duplicateEffects, readEffects, ReplayGithub } from "../src/tools/replay-github.js";
import { settle } from "../src/worker/worker.js";
import { loadCheckpoint, rewindCheckpoint, saveCheckpoint, type SavedCheckpoint } from "../src/workflow/checkpoint.js";
import { runCase } from "../src/workflow/run-case.js";
import { readLog } from "./helpers.js";

const WS = "petclinic-team";
const REPO = "petclinic-night";
const PARKED = "the crew was updated; run restart-from to continue this case";
const RESUMED = "resumed under a changed workflow graph (restart-from)";
const config = ConfigSchema.parse({ workspaces: [{ id: WS, repos: [{ name: REPO, github: "o/petclinic" }] }] });
const journals: SqliteOmegaDurableTaskJournalStore[] = [];
afterEach(() => {
  journals.splice(0).forEach((j) => j.close());
});

function setup() {
  const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-graph-")));
  const queue = new CaseQueue({ workspaces: config.workspaces, queue: createWorkQueue({}) });
  const fixture = loadFixture(fixtureDir(WS, REPO));
  const payload = caseFromFixture(WS, REPO, fixture, new Date());
  const file = paths.checkpoint(WS, payload.caseId);
  const log = new NightLog(paths, WS);
  queue.enqueue(payload);

  const lease = (): CaseLease => {
    const next = queue.leaseNext("h-w1");
    if (next === undefined) {
      throw new Error("nothing to lease");
    }
    return next;
  };
  const run = async (held: CaseLease, onPr?: () => void) => {
    const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
    journals.push(journal);
    let prSeen = false;
    const github = new ReplayGithub({
      file: paths.replayGithub(WS), workspaceId: WS, latencyMs: onPr === undefined ? 0 : 1,
      onEffect: (e) => {
        if (onPr !== undefined && e.kind === "pr") {
          prSeen = true;
          onPr();
        }
      },
      // Stands in for a kill: GitHub accepted the PR and the call never returns.
      delay: () => (prSeen ? new Promise<void>(() => undefined) : Promise.resolve()),
    });
    return runCase(held.payload, { paths, journal, github, log, fixture });
  };
  /** Dies inside open-draft-pr, after GitHub said yes. */
  const crash = (held: CaseLease) => new Promise<void>((resolve) => {
    void run(held, resolve);
  });
  /** The crew was updated: the checkpoint on disk was written under a graph with another fingerprint. */
  const updateCrew = () => {
    const saved = loadCheckpoint(file) as SavedCheckpoint;
    saveCheckpoint(file, { ...saved, checkpoint: { ...saved.checkpoint, graphFingerprint: "0".repeat(64) } });
  };
  const restartFrom = (stage: StageName, status: string) => {
    writeRestartFrom(paths, WS, payload.caseId, stage);
    pollWorkspace(paths, queue, config.workspaces[0]!, () => new Date(), () => status);
  };
  const lines = () => readLog(paths, WS);
  const starts = (stage: StageName) => lines().filter((l) => l.event === "stage.started" && l.stage === stage).length;
  const changed = () => lines().filter((l) => l.event === "case.graph_changed").map((l) => l.detail);
  const effects = () => readEffects(paths.replayGithub(WS));
  return { queue, file, log, payload, lease, run, crash, updateCrew, restartFrom, lines, starts, changed, effects };
}

describe("restart-from after the crew was updated", () => {
  it("runs under the changed graph from the chosen stage, journals it once and repeats no side effect", async () => {
    const t = setup();
    const first = t.lease();
    expect((await t.run(first)).status).toBe("succeeded");
    t.queue.complete(first.leaseId, { ok: true });
    t.updateCrew();
    t.restartFrom("investigate", "done");
    expect((await t.run(t.lease())).status).toBe("succeeded");
    expect(t.changed()).toEqual([RESUMED]);
    expect([t.starts("reproduce"), t.starts("investigate"), t.starts("deliver")]).toEqual([1, 2, 2]);
    expect(duplicateEffects(t.effects())).toEqual([]);
    expect(t.effects()).toHaveLength(5);
  });

  it("says nothing about the graph when it did not change", async () => {
    const t = setup();
    const first = t.lease();
    await t.run(first);
    t.queue.complete(first.leaseId, { ok: true });
    t.restartFrom("verify", "done");
    expect((await t.run(t.lease())).status).toBe("succeeded");
    expect(t.changed()).toEqual([]);
  });

  it("starts fresh from the stage, reusing earlier outputs, when the old graph does not map onto the new one", async () => {
    const t = setup();
    const first = t.lease();
    await t.run(first);
    t.queue.complete(first.leaseId, { ok: true });
    // The old graph had a `triage` step between Reproduce and Investigate that the new one lacks.
    const saved = loadCheckpoint(t.file) as SavedCheckpoint;
    const c = saved.checkpoint;
    const viaTriage = c.matchedEdgeIds.flatMap((e) => (e === "reproduce-investigate" ? ["reproduce-triage", "triage-investigate"] : [e]));
    saveCheckpoint(t.file, {
      ...saved,
      checkpoint: { ...c, graphFingerprint: "0".repeat(64), completedNodeIds: [...c.completedNodeIds, "triage"], matchedEdgeIds: viaTriage },
    });
    t.restartFrom("investigate", "done");
    expect((await t.run(t.lease())).status).toBe("succeeded");
    expect(t.changed()).toEqual([`${RESUMED}: started fresh from Investigate, reusing the outputs of Trigger, Screen, Reproduce`]);
    expect([t.starts("reproduce"), t.starts("investigate")]).toEqual([1, 2]);
    expect(duplicateEffects(t.effects())).toEqual([]);
  });

  it("can start at a stage the old graph did not have, but not at one the case was routed past", async () => {
    const t = setup();
    await t.run(t.lease());
    const saved = loadCheckpoint(t.file) as SavedCheckpoint;
    const c = saved.checkpoint;
    const without = (edges: readonly string[]): SavedCheckpoint => ({
      ...saved,
      checkpoint: { ...c, completedNodeIds: c.completedNodeIds.filter((id) => id !== "reproduce"), matchedEdgeIds: [...edges] },
    });
    expect(rewindCheckpoint(without(["input-trigger", "trigger-screen", "screen-investigate"]), "reproduce")?.checkpoint.nextNodeIds).toEqual(["reproduce"]);
    expect(() => rewindCheckpoint(without(["input-trigger", "trigger-screen", "screen-deliver"]), "reproduce")).toThrow(/never reached Reproduce/);
  });
});

describe("an automatic resume after the crew was updated", () => {
  it("parks the case, changes nothing, and restart-from then continues it with no duplicate", async () => {
    const t = setup();
    const held = t.lease();
    await t.crash(held);
    t.updateCrew();
    const before = loadCheckpoint(t.file);
    const outcome = await t.run(held);
    expect(outcome).toEqual({ status: "failed", error: PARKED, retryable: false });
    expect(t.lines().filter((l) => l.event === "case.needs_person").map((l) => l.detail)).toEqual([PARKED]);
    expect(t.lines().some((l) => l.event === "case.resumed")).toBe(false);
    expect(loadCheckpoint(t.file)).toEqual(before);

    settle(t.queue, t.log, held, outcome, "h-w1");
    expect(t.queue.leaseNext("h-w1")).toBeUndefined();
    t.restartFrom("verify", "needs_person");
    expect((await t.run(t.lease())).status).toBe("succeeded");
    expect(t.changed()).toEqual([RESUMED]);
    expect(duplicateEffects(t.effects())).toEqual([]);
    expect(t.effects().filter((e) => e.kind === "pr")).toHaveLength(1);
  });

  it("parks a restarted case too, once it has made progress and the crew is updated again", async () => {
    const t = setup();
    const first = t.lease();
    await t.run(first);
    t.queue.complete(first.leaseId, { ok: true });
    t.restartFrom("investigate", "done");
    const again = t.lease();
    // The restarted run got past Investigate, then died: its checkpoint is no longer the one restart-from wrote.
    await t.run(again);
    const saved = loadCheckpoint(t.file) as SavedCheckpoint;
    expect(saved.restart).toBeUndefined();
    saveCheckpoint(t.file, rewindCheckpoint(saved, "change") as SavedCheckpoint);
    t.updateCrew();
    expect(await t.run(again)).toMatchObject({ status: "failed", error: PARKED, retryable: false });
  });
});
