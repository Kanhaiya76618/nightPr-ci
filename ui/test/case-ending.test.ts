import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CaseCards } from "../src/case/CasesColumn.js";
import { statusWord } from "../src/case/case-model.js";
import { crewStateOf, glimBubble, glimPose } from "../src/guide/glim-pose.js";
import { guideState, INITIAL_GUIDE_STATE } from "../src/guide/guideState.js";
import { StageGrid } from "../src/pages/StageView.js";
import { canRestart } from "../src/restart.js";
import { ENDED_WITHOUT_FIX, STATUS_META, toStatus } from "../src/stage-cell.js";

const STAGES = ["trigger", "screen", "reproduce", "investigate", "change", "verify", "deliver"];
const notReproduced = ["done", "done", "done", "skipped", "skipped", "skipped", "done"];
const WHY = "could not reproduce: all test runs passed";

const row = (status: string, extra: object = {}) => ({
  caseId: "cccccccccccc", title: "Owner tests fail", night: "2026-12-22", status, stage: null, prNumber: null, resumed: false,
  updatedAt: "2026-12-22T20:00:00Z", ...extra,
});

describe("statuses of a case that fixed nothing", () => {
  it("have their own words and icons, none of them Passed or the pass tick", () => {
    expect(STATUS_META.not_reproduced.label).toBe("Not reproduced");
    expect(statusWord("not_reproduced")).toBe("Not reproduced");
    expect(statusWord("no_leads")).toBe("Nothing to hunt");
    expect(statusWord("nothing_to_fix")).toBe("Nothing to fix");
    expect(statusWord("reviewed")).toBe("Reviewed");
    expect(statusWord("report_only")).toBe("Report only");
    const icons = new Set(Object.values(STATUS_META).map((m) => m.icon));
    expect(icons.size).toBe(Object.keys(STATUS_META).length);
    for (const s of ENDED_WITHOUT_FIX) {
      expect(toStatus(s)).toBe(s);
      expect(STATUS_META[s].label).not.toBe("Passed");
      expect(STATUS_META[s].icon).not.toBe("✓");
      expect(canRestart(s)).toBe(true);
    }
  });
});

describe("the case card", () => {
  it("says Not reproduced and why, never Passed", () => {
    const html = renderToStaticMarkup(createElement(CaseCards, { ws: "ws", cases: [row("not_reproduced", { ending: "not_reproduced", endingWhy: WHY })] }));
    expect(html).toContain('class="st-icon st-not_reproduced"');
    expect(html).toContain('aria-label="Not reproduced"');
    expect(html).toContain(`<span class="case-item-why" title="${WHY}">${WHY}</span>`);
    expect(html).not.toContain("Passed");
  });

  it("shows no reason line for a case still running", () => {
    expect(renderToStaticMarkup(createElement(CaseCards, { ws: "ws", cases: [row("running")] }))).not.toContain("case-item-why");
  });
});

describe("Stage View", () => {
  it("says how a case ended and why, and its skipped stages say Skipped, not Waiting", () => {
    const html = renderToStaticMarkup(createElement(StageGrid, { ws: "ws", averages: {}, rows: [{
      caseId: "cccccccccccc", title: "Owner tests fail", night: "2026-12-22", status: "not_reproduced", endingWhy: WHY,
      stages: STAGES.map((stage, i) => ({ stage, status: notReproduced[i] ?? "pending" })),
    }] }));
    expect(html).toContain('class="chip chip-not_reproduced"');
    expect(html).toContain("Not reproduced");
    expect(html).toContain(WHY);
    expect(html.match(/Skipped/g)?.length).toBeGreaterThanOrEqual(3);
    expect(html).not.toContain("Waiting");
  });
});

describe("Glim and a case that fixed nothing", () => {
  const stages = STAGES.map((stage, i) => ({ stage, status: notReproduced[i] ?? "pending", why: "" }));

  it("does not jump for joy on the timeline, and says how it ended instead of all done", () => {
    expect(glimPose(notReproduced, 6, false).action).toBe("jump");
    expect(glimPose(notReproduced, 6, false, "not_reproduced")).toMatchObject({ at: 6, action: "stand" });
    expect(glimBubble(stages, { status: "not_reproduced", why: WHY }).text).toBe(`Not reproduced: ${WHY}`);
    expect(glimBubble(stages).text).toBe("All seven stages are done.");
  });

  it("is not happy when the case completes", () => {
    const ended = guideState(INITIAL_GUIDE_STATE, { event: "case.meta", detail: JSON.stringify({ ending: "not_reproduced", endingWhy: WHY }) });
    expect(guideState(ended, { event: "case.completed" }).mood).not.toBe("happy");
    expect(guideState(INITIAL_GUIDE_STATE, { event: "case.completed" }).mood).toBe("happy");
    const fixed = guideState(INITIAL_GUIDE_STATE, { event: "case.meta", detail: JSON.stringify({ ending: "fixed" }) });
    expect(guideState(fixed, { event: "case.completed" }).mood).toBe("happy");
  });

  it("gives no thumbs-up at the desk for a stage pass of such a case", () => {
    const l = (event: string, extra: object = {}) => ({ ts: "2026-12-22T20:00:00.000Z", caseId: "cccccccccccc", event, stage: null, detail: "", ...extra });
    const lines = [
      l("case.leased"), l("stage.started", { stage: "reproduce" }),
      l("case.meta", { detail: JSON.stringify({ ending: "not_reproduced", endingWhy: WHY }) }),
      l("stage.finished", { stage: "reproduce", detail: "done" }), l("stage.started", { stage: "deliver" }),
    ];
    const state = crewStateOf({ lines, cases: [], stopping: false, reportReady: false });
    expect(state.held?.caseId).toBe("cccccccccccc");
    expect(state.lastPass).toBeUndefined();
    const fixedLines = lines.filter((x) => x.event !== "case.meta");
    expect(crewStateOf({ lines: fixedLines, cases: [], stopping: false, reportReady: false }).lastPass?.stage).toBe("reproduce");
  });
});
