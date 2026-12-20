import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WitnessBrowserView } from "../src/witness/WitnessBrowser.js";
import {
  actionSentence, applyLive, emptyRun, frameFor, pairedStep, stepReducer, whyLines, whyNoFrames, type StepState, type WitnessAction, type WitnessRunData,
} from "../src/witness/witness-model.js";

const base = { workspaceId: "petclinic-team", caseId: "3523ccf763b4", journey: "find-owner" };
const act = (step: number, over: Partial<WitnessAction>): WitnessAction => ({
  ...base, label: "after", step, ts: 1_000 + step * 100, url: "http://app:8080/owners/find", action: "goto", result: "pass", ...over,
});

const run: WitnessRunData = {
  viewport: { width: 1280, height: 720 },
  frames: [
    { ts: 1_050, url: "/api/ws/petclinic-team/cases/3523ccf763b4/frames/after/find-owner/1050.jpg", label: "after", journey: "find-owner" },
    { ts: 1_350, url: "/api/ws/petclinic-team/cases/3523ccf763b4/frames/after/find-owner/1350.jpg", label: "after", journey: "find-owner" },
  ],
  actions: [
    act(1, { action: "goto", title: "PetClinic :: Find owners" }),
    act(2, { action: "type", target: { role: "textbox", name: "Last name" }, value: "Max", x: 640, y: 200 }),
    act(3, { action: "click", target: { role: "button", name: "Find Owner" }, x: 320, y: 360 }),
    act(4, { action: "assert", target: { role: "table", name: "Pets" }, note: "pet 'Max' is shown", url: "http://app:8080/owners/7" }),
  ],
};

const stages = (statuses: readonly string[]) =>
  ["trigger", "screen", "reproduce", "investigate", "change", "verify", "deliver"].map((stage, i) => ({ stage, status: statuses[i] ?? "pending", why: "" }));

describe("Witness actions in plain words", () => {
  it("says what the browser did", () => {
    expect(run.actions.map(actionSentence)).toEqual([
      "Opened /owners/find", "Typed 'Max' in Last name", "Clicked Find Owner", "Checked: pet 'Max' is shown ✓",
    ]);
    expect(actionSentence(act(5, { action: "assert", note: "owner page opens", result: "fail" }))).toBe("Checked: owner page opens ✕");
    expect(actionSentence(act(6, { action: "screenshot", note: "result page" }))).toBe("Took a picture: result page");
  });

  it("shows the frame at or just before an action", () => {
    expect(frameFor(run.frames, run.actions[2]!)?.ts).toBe(1_050);
    expect(frameFor(run.frames, run.actions[3]!)?.ts).toBe(1_350);
    expect(frameFor([], run.actions[0]!)).toBeUndefined();
  });

  it("steps back and forward, jumps to an action, and pairs a step with the other build", () => {
    let s: StepState = { index: 0, label: "after" };
    s = stepReducer(s, { type: "back" }, 4);
    expect(s.index).toBe(0);
    s = stepReducer(stepReducer(s, { type: "forward" }, 4), { type: "forward" }, 4);
    expect(s.index).toBe(2);
    expect(stepReducer(s, { type: "jump", index: 9 }, 4).index).toBe(3);
    const both = [...run.actions, act(3, { label: "before", action: "click", target: { role: "button", name: "Find Owner" } })];
    expect(pairedStep(both, both[2]!, "before")).toBe(4);
    expect(pairedStep(both, both[0]!, "before")).toBe(4);
  });

  it("merges live records, and a new run of a journey replaces its old steps", () => {
    let live = emptyRun();
    live = applyLive(live, { kind: "action", ...act(1, {}) });
    live = applyLive(live, { kind: "frame", ...run.frames[0]! });
    expect(live.actions).toHaveLength(1);
    live = applyLive(live, { kind: "run", ...base, label: "after", viewport: { width: 1280, height: 720 } });
    expect(live.actions).toEqual([]);
    expect(live.frames).toEqual([]);
  });
});

describe("why there are no frames", () => {
  it("says in plain words where the case stopped or is", () => {
    expect(whyNoFrames(stages(["done", "done", "failed"]))).toBe("This case stopped at Reproduce, so the browser check didn't run yet.");
    expect(whyNoFrames(stages(["done", "done", "done", "needs_person"]))).toBe("This case is waiting for you at Investigate, so the browser check didn't run yet.");
    expect(whyNoFrames(stages(["done", "done", "done", "done", "done", "skipped"]))).toBe("This repo has no browser journeys, so no browser check was needed.");
    expect(whyNoFrames(stages(["done", "done", "running"]))).toBe("The case is at Reproduce; the browser check runs during Verify.");
    expect(whyNoFrames(stages(["done", "done", "done", "done", "done", "running"]))).toBe("The browser check is starting; frames show up here as Chromium runs.");
    expect(whyNoFrames(stages(["done", "done", "done", "done", "done", "done"]))).toBe("The browser check left no frames for this case.");
  });
});

describe("why lines", () => {
  it("link the browser check to the code change, with its diff and the PR", () => {
    const lines = whyLines([
      { ts: "t", agent: "Fixer", caseId: "c", event: "narrate", stage: "change", what: "Changed Owner.java getPet()", why: "equals → equalsIgnoreCase, so this page now finds 'Max'", source: { type: "file", ref: "src/main/java/Owner.java", excerpt: "-  if (name.equals(n))\n+  if (name.equalsIgnoreCase(n))" } },
      { ts: "t", agent: "Courier", caseId: "c", event: "narrate", stage: "verify", what: "Opened draft PR #14", source: { type: "pr", ref: "#14", url: "https://github.com/o/r/pull/14" } },
      { ts: "t", agent: "Reproducer", caseId: "c", event: "narrate", stage: "reproduce", what: "Reproduce: failed" },
    ]);
    expect(lines.changes).toEqual([{ text: "Changed Owner.java getPet(): equals → equalsIgnoreCase, so this page now finds 'Max'", diff: "-  if (name.equals(n))\n+  if (name.equalsIgnoreCase(n))", file: "src/main/java/Owner.java" }]);
    expect(lines.prUrl).toBe("https://github.com/o/r/pull/14");
  });
});

describe("the Witness browser panel", () => {
  const render = (props: Partial<Parameters<typeof WitnessBrowserView>[0]> = {}): string => renderToStaticMarkup(createElement(WitnessBrowserView, {
    run, live: true, stages: stages(["done", "done", "done", "done", "done", "running"]), narration: [], reducedMotion: true, ...props,
  }));

  it("looks like a browser window: dots, a tab with the page title, the address bar and the LIVE badge", () => {
    const html = render();
    expect(html.match(/class="wb-dot /g)).toHaveLength(3);
    expect(html).toContain('<span class="wb-tab-title">PetClinic :: Find owners</span>');
    expect(html).toMatch(/<div class="wb-address"[^>]*>http:\/\/app:8080\/owners\/7<\/div>/);
    expect(html).toContain("LIVE · Chromium (Playwright)");
    expect(html).toContain('src="/api/ws/petclinic-team/cases/3523ccf763b4/frames/after/find-owner/1350.jpg"');
  });

  it("lists the actions in plain words, pass and fail with their icons", () => {
    const html = render();
    for (const s of ["Opened /owners/find", "Typed &#x27;Max&#x27; in Last name", "Clicked Find Owner", "Checked: pet &#x27;Max&#x27; is shown ✓"]) {
      expect(html).toContain(s);
    }
    expect(html.match(/class="wb-action wb-pass/g)).toHaveLength(4);
  });

  it("replays with step back and forward when the run is over", () => {
    const html = render({ live: false });
    expect(html).toContain("Replay · Chromium (Playwright)");
    expect(html).toContain(">Step back</button>");
    expect(html).toContain(">Step forward</button>");
  });

  it("says why there are no frames instead of showing a black box", () => {
    const html = render({ run: emptyRun(), live: false, stages: stages(["done", "done", "failed"]) });
    expect(html).toContain("This case stopped at Reproduce, so the browser check didn&#x27;t run yet.");
    expect(html).not.toContain("<img");
  });
});
