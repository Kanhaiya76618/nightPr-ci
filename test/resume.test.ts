import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore, type OmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NightLog, type LogLine } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { caseFromFixture, fixtureDir, loadFixture } from "../src/replay/fixture.js";
import { ReplayGithub, duplicateEffects, readEffects, type ReplayEffect } from "../src/tools/replay-github.js";
import { loadCheckpoint, resumeMessage } from "../src/workflow/checkpoint.js";
import { runCase } from "../src/workflow/run-case.js";

const WS = "petclinic-team";
const REPO = "petclinic-night";

let paths: Paths;
let journal: SqliteOmegaDurableTaskJournalStore;

beforeEach(async () => {
  paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-resume-")));
  journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
});

afterEach(() => {
  journal.close();
});

function logLines(): LogLine[] {
  const dir = path.dirname(paths.runLog(WS, "2000-01-01"));
  return readdirSync(dir)
    .flatMap((f) => readFileSync(path.join(dir, f), "utf8").split("\n"))
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as LogLine);
}

function deps(github: ReplayGithub, j: OmegaDurableTaskJournalStore = journal) {
  return { paths, journal: j, github, log: new NightLog(paths, WS), fixture: loadFixture(fixtureDir(WS, REPO)) };
}

function github(options: { hangOnPr?: boolean; onEffect?: (e: ReplayEffect) => void } = {}): ReplayGithub {
  let prSeen = false;
  return new ReplayGithub({
    file: paths.replayGithub(WS),
    workspaceId: WS,
    latencyMs: options.hangOnPr === true ? 1 : 0,
    onEffect: (e) => {
      prSeen ||= e.kind === "pr";
      options.onEffect?.(e);
    },
    // Stands in for the kill: after GitHub accepts the PR, the call never returns, so the journal says "started".
    delay: () => (prSeen ? new Promise<void>(() => undefined) : Promise.resolve()),
  });
}

describe("resume after a crash", () => {
  it("runs all seven stages once with one effect of each kind", async () => {
    const payload = caseFromFixture(WS, REPO, loadFixture(fixtureDir(WS, REPO)), new Date());
    const outcome = await runCase(payload, deps(github()));
    expect(outcome.status).toBe("succeeded");
    const effects = readEffects(paths.replayGithub(WS));
    expect(effects.map((e) => e.kind).sort((a, b) => a.localeCompare(b))).toEqual(["comment", "label", "merge", "pr", "pr-body", "push"]);
    const started = logLines().filter((l) => l.event === "stage.started").map((l) => l.stage);
    expect(started).toEqual(["trigger", "screen", "reproduce", "investigate", "change", "verify", "deliver"]);
    expect(logLines().some((l) => l.event === "narrate" && l.what !== undefined && l.why !== undefined)).toBe(true);
  });

  it("resumes at Verify, skips finished stages and steps, and never repeats a side effect", async () => {
    const payload = caseFromFixture(WS, REPO, loadFixture(fixtureDir(WS, REPO)), new Date());
    let prAccepted: () => void = () => undefined;
    const accepted = new Promise<void>((resolve) => {
      prAccepted = resolve;
    });
    // First run: dies inside open-draft-pr after GitHub said yes.
    void runCase(payload, deps(github({ hangOnPr: true, onEffect: (e) => e.kind === "pr" && prAccepted() })));
    await accepted;

    const saved = loadCheckpoint(paths.checkpoint(WS, payload.caseId));
    expect(saved?.checkpoint.nextNodeIds).toContain("verify");

    // Restart: a new journal connection, a new GitHub client, the same files.
    const journal2 = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
    try {
      const outcome = await runCase(payload, deps(github(), journal2));
      expect(outcome.status).toBe("succeeded");
      expect(outcome.resumeMessage).toMatch(
        new RegExp(`^Resumed case ${payload.caseId} at Verify \\(stage 6 of 7\\)\\. Skipped 5 finished stages and \\d+ finished steps\\.$`),
      );
    } finally {
      journal2.close();
    }

    const effects = readEffects(paths.replayGithub(WS));
    expect(duplicateEffects(effects)).toEqual([]);
    expect(effects.map((e) => e.kind).sort((a, b) => a.localeCompare(b))).toEqual(["comment", "label", "merge", "pr", "pr-body", "push"]);

    const lines = logLines();
    const startedStages = lines.filter((l) => l.event === "stage.started").map((l) => l.stage);
    expect(startedStages.filter((s) => s === "trigger")).toHaveLength(1);
    expect(startedStages.filter((s) => s === "verify")).toHaveLength(2);
    expect(lines.some((l) => l.event === "step.replayed" && l.step === "push" && l.idempotentSkip)).toBe(true);
    expect(lines.some((l) => l.event === "step.takeover" && l.step === "open-draft-pr")).toBe(true);
    expect(lines.some((l) => l.event === "step.finished" && l.step === "open-draft-pr" && l.idempotentSkip)).toBe(true);
  });

  it("treats a finished checkpoint as done without running anything", async () => {
    const payload = caseFromFixture(WS, REPO, loadFixture(fixtureDir(WS, REPO)), new Date());
    await runCase(payload, deps(github()));
    const again = await runCase(payload, deps(github()));
    expect(again.status).toBe("succeeded");
    expect(readEffects(paths.replayGithub(WS))).toHaveLength(6);
  });
});

describe("resumeMessage", () => {
  it("names the stage and counts with singular and plural forms", () => {
    const checkpoint = {
      id: "c", phase: "after_superstep" as const, superstep: 2, createdAt: "", scheduledNodeIds: [], matchedEdgeIds: [], state: {},
      completedNodeIds: ["input", "trigger"], nextNodeIds: ["screen"],
    };
    expect(resumeMessage("3f9a2c1d0000", checkpoint, 1)).toBe(
      "Resumed case 3f9a2c1d0000 at Screen (stage 2 of 7). Skipped 1 finished stage and 1 finished step.",
    );
  });
});
