import { describe, expect, it } from "vitest";
import { buildTimeline, frameAt, playerReducer, stepsUntil, type PlayerState } from "../ui/src/theatre/player.js";

const t = (s: number): string => new Date(Date.UTC(2026, 11, 19, 22, 0, s)).toISOString();
const narration = [
  { ts: t(0), agent: "Witness", caseId: "c", event: "narrate", what: "Starting journey add-pet" },
  { ts: t(4), agent: "Witness", caseId: "c", event: "narrate", what: "Journey add-pet passed" },
];
const frames = [
  { ts: t(1), url: "/f/1.jpg", label: "after", journey: "add-pet" },
  { ts: t(2), url: "/f/2.jpg", label: "after", journey: "add-pet" },
  { ts: t(3), url: "/f/3.jpg", label: "after", journey: "add-pet" },
];

describe("the Theatre replay player", () => {
  it("syncs narration and frames by timestamp on one timeline", () => {
    const tl = buildTimeline(narration, [...frames].reverse());
    expect(tl.startMs).toBe(Date.parse(t(0)));
    expect(tl.durationMs).toBe(4_000);
    expect(tl.frames.map((f) => f.url)).toEqual(["/f/1.jpg", "/f/2.jpg", "/f/3.jpg"]);
    expect(frameAt(tl, 0)).toBeUndefined();
    expect(frameAt(tl, 2_500)?.url).toBe("/f/2.jpg");
    expect(frameAt(tl, 9_000)?.url).toBe("/f/3.jpg");
    expect(stepsUntil(tl, 3_999).map((n) => n.what)).toEqual(["Starting journey add-pet"]);
    expect(stepsUntil(tl, 4_000)).toHaveLength(2);
  });

  it("plays, pauses, changes speed and scrubs, and stops at the end", () => {
    const tl = buildTimeline(narration, frames);
    let s: PlayerState = { positionMs: 0, playing: false, speed: 1 };
    s = playerReducer(s, { type: "tick", dtMs: 500 }, tl);
    expect(s.positionMs).toBe(0);
    s = playerReducer(s, { type: "play" }, tl);
    s = playerReducer(s, { type: "speed", speed: 4 }, tl);
    s = playerReducer(s, { type: "tick", dtMs: 500 }, tl);
    expect(s.positionMs).toBe(2_000);
    s = playerReducer(s, { type: "seek", positionMs: -5 }, tl);
    expect(s.positionMs).toBe(0);
    s = playerReducer(s, { type: "seek", positionMs: 3_900 }, tl);
    s = playerReducer(s, { type: "tick", dtMs: 1_000 }, tl);
    expect(s).toMatchObject({ positionMs: 4_000, playing: false });
    s = playerReducer(s, { type: "play" }, tl);
    expect(s).toMatchObject({ positionMs: 0, playing: true });
    s = playerReducer(s, { type: "pause" }, tl);
    expect(s.playing).toBe(false);
  });

  it("handles a case with no frames", () => {
    const tl = buildTimeline(narration, []);
    expect(frameAt(tl, 1_000)).toBeUndefined();
    expect(buildTimeline([], []).durationMs).toBe(0);
  });
});
