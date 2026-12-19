import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import {
  commentStep,
  labelStep,
  mergeStep,
  openDraftPrStep,
  openIssueStep,
  postReviewStep,
  pushStep,
  type CourierDeps,
} from "../src/courier/actions.js";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import type { CaseContext } from "../src/stages/context.js";
import { runStageEpoch, type StageStep } from "../src/stages/stage-epoch.js";
import { ReplayGithub, duplicateEffects, readEffects } from "../src/tools/replay-github.js";
import { readLog } from "./helpers.js";

const WS = "team-a";
const CASE = "0123456789ab";
const SHA = "5e1d0c93b7a2f4e6d8c0b1a3f5e7d9c2b4a6f8e0";

type Build = (d: CourierDeps) => StageStep;

/** Every GitHub write the crew has (SPEC §8). */
const ACTIONS: Record<string, Build> = {
  push: (d) => pushStep(d, `nightcrawler/${CASE}`, SHA),
  openDraftPR: (d) => openDraftPrStep(d, { head: `nightcrawler/${CASE}`, title: "Fix", body: "Learned from: PR #41" }),
  comment: (d) => commentStep(d, 1, "report", "tests x3 passed"),
  addLabel: (d) => labelStep(d, 1, "nightcrawler"),
  openIssue: (d) => openIssueStep(d, "plan", "Major upgrade plan", "Spring Boot 4 migration plan"),
  postReview: (d) => postReviewStep(d, { prNumber: 1, headSha: SHA, body: "1 confirmed bug", comments: [] }),
  mergeIntoNightIntegration: (d) => mergeStep(d, 1, SHA, { cloudGatePassed: true, promotion: "promote" }),
};

function setup() {
  const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-courier-")));
  return { paths, file: paths.replayGithub(WS) };
}

function ctxFor(paths: Paths, journal: SqliteOmegaDurableTaskJournalStore, resumed: boolean): CaseContext {
  return {
    payload: { caseId: CASE, workspaceId: WS, repo: "repo", kind: "test_failure", title: "t", night: "2026-12-19" },
    journal,
    log: new NightLog(paths, WS),
    resumed,
  } as unknown as CaseContext;
}

describe("Courier actions: check-before-act", () => {
  for (const [name, build] of Object.entries(ACTIONS)) {
    it(`${name}: a second run finds the effect and skips`, async () => {
      const { file } = setup();
      const github = new ReplayGithub({ file, workspaceId: WS });
      const step = build({ github, caseId: CASE });
      const first = await step.run({ idempotencyKey: "k", prior: {} });
      const second = await step.run({ idempotencyKey: "k", prior: {} });
      expect(first).not.toHaveProperty("idempotentSkip");
      expect(second).toMatchObject({ idempotentSkip: true });
      expect(readEffects(file)).toHaveLength(1);
    });

    it(`${name}: a crash after GitHub said yes, then a restart, makes exactly one effect`, async () => {
      const { paths, file } = setup();
      const journal1 = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
      let accepted: () => void = () => undefined;
      const done = new Promise<void>((resolve) => {
        accepted = resolve;
      });
      // The call records its effect, then never returns: the process "dies" with the journal at `started`.
      const dying = new ReplayGithub({ file, workspaceId: WS, latencyMs: 1, onEffect: () => accepted(), delay: () => new Promise(() => undefined) });
      void runStageEpoch(ctxFor(paths, journal1, false), "deliver", [build({ github: dying, caseId: CASE })]);
      await done;

      const journal2 = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
      const live = new ReplayGithub({ file, workspaceId: WS });
      const epoch = await runStageEpoch(ctxFor(paths, journal2, true), "deliver", [build({ github: live, caseId: CASE })]);
      journal2.close();
      journal1.close();

      expect(Object.values(epoch.results)[0]).toMatchObject({ idempotentSkip: true });
      expect(duplicateEffects(readEffects(file))).toEqual([]);
      expect(readEffects(file)).toHaveLength(1);
      expect(readLog(paths, WS).some((l) => l.event === "step.takeover")).toBe(true);
    });
  }
});

describe("Courier refusals", () => {
  it("never pushes outside nightcrawler/*, and never pushes to night-integration", async () => {
    const github = new ReplayGithub({ file: setup().file, workspaceId: WS });
    for (const branch of ["main", "night-integration", "nightcrawler/../main"]) {
      await expect(pushStep({ github, caseId: CASE }, branch, SHA).run({ idempotencyKey: "k", prior: {} })).rejects.toThrow(/push refused/);
    }
    expect(github.effects()).toEqual([]);
  });

  it("refuses the merge without a passing Cloud gate and a promote decision", async () => {
    const github = new ReplayGithub({ file: setup().file, workspaceId: WS });
    const d = { github, caseId: CASE };
    await expect(mergeStep(d, 1, SHA, { cloudGatePassed: false, promotion: "promote" }).run({ idempotencyKey: "k", prior: {} })).rejects.toThrow(/merge refused/);
    await expect(mergeStep(d, 1, SHA, { cloudGatePassed: true, promotion: "needs_human" }).run({ idempotencyKey: "k", prior: {} })).rejects.toThrow(/promotion needs_human/);
    expect(github.effects()).toEqual([]);
  });

  it("puts the hidden marker in PR, issue, comment and review bodies", async () => {
    const { file } = setup();
    const github = new ReplayGithub({ file, workspaceId: WS });
    for (const name of ["openDraftPR", "comment", "openIssue", "postReview"]) {
      await ACTIONS[name]?.({ github, caseId: CASE }).run({ idempotencyKey: "k", prior: {} });
    }
    const keys = readEffects(file).filter((e) => e.kind !== "pr").map((e) => e.key);
    expect(keys.every((k) => k.includes(`<!-- nightcrawler:${CASE}:`))).toBe(true);
  });
});
