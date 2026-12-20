import { describe, expect, it } from "vitest";
import { EYE_SHAPES, SEGMENT_COLOURS, bodyPlan, lampColour, triangleCount } from "../ui/src/guide/body.js";
import { MAX_DPR, MAX_FPS, chooseRenderer, frameLoopFor } from "../ui/src/guide/render-policy.js";
import { INITIAL_GUIDE_STATE, guideState, type SegmentGlow } from "../ui/src/guide/guideState.js";
import { TOUR_STOPS, initialTour, tourReducer } from "../ui/src/guide/tour.js";

describe("which Glim to show", () => {
  it("shows 3D only with WebGL, no reduced motion and animation on", () => {
    expect(chooseRenderer({ webgl: true, reducedMotion: false, animationOff: false })).toBe("3d");
    expect(chooseRenderer({ webgl: false, reducedMotion: false, animationOff: false })).toBe("2d");
    expect(chooseRenderer({ webgl: true, reducedMotion: true, animationOff: false })).toBe("2d");
    expect(chooseRenderer({ webgl: true, reducedMotion: false, animationOff: true })).toBe("2d");
  });
});

describe("render cost", () => {
  it("caps the pixel ratio at 1.5", () => {
    expect(MAX_DPR).toBe(1.5);
  });

  it("renders on demand when idle, at most 30 fps while animating, and not at all when hidden", () => {
    expect(MAX_FPS).toBe(30);
    expect(frameLoopFor("idle", false)).toEqual({ mode: "demand", fps: 0 });
    expect(frameLoopFor("working", false)).toEqual({ mode: "animating", fps: 30 });
    expect(frameLoopFor("happy", false).fps).toBeLessThanOrEqual(30);
    for (const mood of ["idle", "working", "alarmed", "asleep"] as const) {
      expect(frameLoopFor(mood, true)).toEqual({ mode: "stopped", fps: 0 });
    }
  });
});

describe("the 3D body plan (procedural, no assets)", () => {
  it("has seven segments shrinking from 0.42 to 0.22, glowing with the stage statuses", () => {
    const glows: SegmentGlow[] = ["done", "done", "running", "failed", "needsPerson", "skipped", "unlit"];
    const state = { ...INITIAL_GUIDE_STATE, segments: glows };
    const plan = bodyPlan(state);
    expect(plan.segments).toHaveLength(7);
    expect(plan.segments[0]?.radius).toBeCloseTo(0.42);
    expect(plan.segments[6]?.radius).toBeCloseTo(0.22);
    expect(plan.segments.map((s) => s.emissive)).toEqual([
      SEGMENT_COLOURS.done, SEGMENT_COLOURS.done, SEGMENT_COLOURS.running, SEGMENT_COLOURS.failed,
      SEGMENT_COLOURS.needsPerson, SEGMENT_COLOURS.skipped, SEGMENT_COLOURS.unlit,
    ]);
    expect(plan.segments.every((s) => s.opacity > 0.8 && s.opacity < 0.9)).toBe(true);
  });

  it("draws moods with eye shapes only, and a red lamp in quarantine", () => {
    expect(bodyPlan({ ...INITIAL_GUIDE_STATE, mood: "happy" }).eyes).toBe(EYE_SHAPES.happy);
    expect(EYE_SHAPES.asleep).toBe("dash");
    expect(EYE_SHAPES.alarmed).toBe("chevron");
    expect(EYE_SHAPES.thinking).toBe("cursor");
    const quarantined = guideState(INITIAL_GUIDE_STATE, { event: "narrate", stage: "screen", what: "Screen verdict: quarantine", why: "x" });
    expect(bodyPlan(quarantined).lamp).toBe(lampColour("alert"));
    expect(lampColour("alert")).not.toBe(lampColour("normal"));
  });

  it("stays within about 5k triangles", () => {
    expect(triangleCount()).toBeLessThanOrEqual(5_000);
  });
});

describe("bubbles are narration only", () => {
  it("no event but narration sets a bubble", () => {
    let s = INITIAL_GUIDE_STATE;
    for (const event of ["stage.started", "stage.finished", "case.completed", "case.failed", "stream.lost", "idle"]) {
      s = guideState(s, { event, stage: "verify", detail: "done", what: "made up", why: "made up" });
    }
    expect(s.bubble).toBeUndefined();
    const n = guideState(s, { event: "narrate", what: "Tirion is fixing A.java", why: "a test fails", source: { type: "log", ref: "r", url: "https://x.invalid/r" } });
    expect(n.bubble).toEqual({ text: "Tirion is fixing A.java: a test fails", sourceLabel: "log r", sourceUrl: "https://x.invalid/r" });
  });
});

describe("the first-visit tour", () => {
  it("has five stops in order", () => {
    expect(TOUR_STOPS.map((s) => s.id)).toEqual(["queue", "pipeline", "theatre", "report", "needs-you"]);
    expect(TOUR_STOPS.every((s) => s.text.length > 0 && s.target.length > 0)).toBe(true);
  });

  it("opens only on a first visit, steps with Next, and ends on the last stop", () => {
    expect(initialTour(false)).toEqual({ open: true, index: 0 });
    expect(initialTour(true)).toEqual({ open: false, index: 0 });
    let s = initialTour(false);
    for (let i = 0; i < 4; i++) {
      s = tourReducer(s, "next");
    }
    expect(s).toEqual({ open: true, index: 4 });
    expect(tourReducer(s, "next")).toEqual({ open: false, index: 4 });
  });

  it("Skip and Esc close it from any stop", () => {
    for (let i = 0; i < 5; i++) {
      const s = { open: true, index: i };
      expect(tourReducer(s, "skip").open).toBe(false);
      expect(tourReducer(s, "escape").open).toBe(false);
    }
    expect(tourReducer({ open: false, index: 2 }, "next")).toEqual({ open: false, index: 2 });
  });
});
