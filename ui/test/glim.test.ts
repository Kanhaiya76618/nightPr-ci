import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { currentStageIndex, glimBubble, glimPose } from "../src/guide/glim-pose.js";
import { StageGraph } from "../src/case/StageGraph.js";
import { GlimContext } from "../src/guide/glim-context.js";

const STAGES = ["trigger", "screen", "reproduce", "investigate", "change", "verify", "deliver"];
const at = (statuses: readonly string[]) => STAGES.map((stage, i) => ({ stage, status: statuses[i] ?? "pending", why: "" }));

describe("where Glim stands", () => {
  it("stands on the node of the current stage", () => {
    expect(currentStageIndex(["done", "done", "running"])).toBe(2);
    expect(currentStageIndex(["done", "done", "done"])).toBe(3);
    expect(currentStageIndex(["done", "failed", "pending"])).toBe(1);
    expect(currentStageIndex(["done", "done", "done", "needs_person", "pending"])).toBe(3);
    expect(currentStageIndex(Array(7).fill("done"))).toBe(6);
    expect(currentStageIndex([])).toBe(0);
  });

  it("hops to the next node when a stage passes, and stands still otherwise", () => {
    const first = glimPose(["done", "running"], undefined, false);
    expect(first).toEqual({ at: 1, from: 1, hop: false, action: "stand", motion: true });
    expect(glimPose(["done", "done", "running"], 1, false)).toEqual({ at: 2, from: 1, hop: true, action: "stand", motion: true });
    expect(glimPose(["done", "done", "running"], 2, false).hop).toBe(false);
  });

  it("sits with a sign when failed, waves when it needs you, and jumps at Deliver when done", () => {
    expect(glimPose(["done", "failed"], 1, false).action).toBe("sign");
    expect(glimPose(["done", "needs_person"], 1, false).action).toBe("wave");
    expect(glimPose(Array(7).fill("done"), 6, false)).toMatchObject({ at: 6, action: "jump" });
  });

  it("never hops with reduced motion: it just appears at the node", () => {
    expect(glimPose(["done", "done", "running"], 1, true)).toEqual({ at: 2, from: 2, hop: false, action: "stand", motion: false });
  });

  it("is drawn on the current box of the stage graph, and moves with it", () => {
    const graph = (statuses: readonly string[], previous?: number) => createElement(StageGraph, {
      stages: at(statuses), selected: "trigger", hrefFor: (s: string) => `#/ws/case/c/${s}`, reducedMotion: false, previousAt: previous,
    });
    const render = (statuses: readonly string[], previous?: number) => renderToStaticMarkup(graph(statuses, previous));
    const before = render(["done", "running"]);
    expect(before).toContain('style="--glim-at:1;--glim-from:1;--glim-n:7"');
    expect(before).toMatch(/class="glim glim-stand"/);
    const after = render(["done", "done", "running"], 1);
    expect(after).toContain('style="--glim-at:2;--glim-from:1;--glim-n:7"');
    expect(after).toMatch(/class="glim glim-stand glim-hop"/);
    expect(after).toContain('aria-label="Glim is at Reproduce"');
    expect(after).not.toContain("legend");
    const hidden = renderToStaticMarkup(createElement(GlimContext.Provider, { value: { hidden: true } }, graph(["done", "running"])));
    expect(hidden).not.toContain("glim-svg");
    expect(hidden).toContain("graph-box");
  });
});

describe("Glim's bubble", () => {
  it("says what passed, from the stage's own words, and what happens next", () => {
    const stages = at(["done", "done", "done", "running"]).map((s) => (s.stage === "reproduce" ? { ...s, why: "12 tests fail the same way" } : s));
    expect(glimBubble(stages)).toEqual({ stage: "investigate", text: "Reproduce passed: 12 tests fail the same way. Now looking for the cause." });
  });

  it("says where the case stopped or needs you, and when it is done", () => {
    expect(glimBubble(at(["done", "failed"]).map((s) => (s.stage === "screen" ? { ...s, why: "quarantined" } : s))))
      .toEqual({ stage: "screen", text: "Stopped at Screen: quarantined" });
    expect(glimBubble(at(["done", "needs_person"])).text).toBe("Screen needs you. See the Needs you link.");
    expect(glimBubble(at(Array(7).fill("done"))).text).toBe("All seven stages are done.");
    expect(glimBubble(at([])).text).toBe("Waiting for Trigger to start.");
  });
});
