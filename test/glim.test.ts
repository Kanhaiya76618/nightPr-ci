import { describe, expect, it } from "vitest";
import { INITIAL_GUIDE_STATE, guideState } from "../ui/src/guide/guideState.js";
import { TOUR_STOPS, initialTour, tourReducer } from "../ui/src/guide/tour.js";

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
