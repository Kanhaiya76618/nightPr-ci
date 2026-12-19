import { describe, expect, it } from "vitest";
import { INITIAL_GUIDE_STATE, guideState, segmentLabel, type CrewEvent, type GuideState } from "../ui/src/guide/guideState.js";

const ev = (over: Partial<CrewEvent>): CrewEvent => ({ event: "log", ...over });
const run = (events: readonly CrewEvent[], start: GuideState = INITIAL_GUIDE_STATE): GuideState => events.reduce(guideState, start);

describe("guideState (Glim)", () => {
  it("starts idle, unlit, with a normal lamp and no bubble", () => {
    expect(INITIAL_GUIDE_STATE).toEqual({ mood: "idle", segments: ["unlit", "unlit", "unlit", "unlit", "unlit", "unlit", "unlit"], lamp: "normal" });
  });

  it("lights a segment per stage status", () => {
    const s = run([
      ev({ event: "stage.started", stage: "trigger" }),
      ev({ event: "stage.finished", stage: "trigger", detail: "done" }),
      ev({ event: "stage.started", stage: "screen" }),
      ev({ event: "stage.finished", stage: "reproduce", detail: "skipped" }),
      ev({ event: "stage.finished", stage: "change", detail: "needs_person" }),
      ev({ event: "stage.failed", stage: "verify" }),
    ]);
    expect(s.segments).toEqual(["done", "running", "skipped", "unlit", "needsPerson", "failed", "unlit"]);
  });

  it("maps events to moods", () => {
    expect(guideState(INITIAL_GUIDE_STATE, ev({ event: "stage.started", stage: "screen" })).mood).toBe("working");
    expect(guideState(INITIAL_GUIDE_STATE, ev({ event: "stage.started", stage: "change" })).mood).toBe("thinking");
    expect(guideState(INITIAL_GUIDE_STATE, ev({ event: "stage.started", stage: "investigate" })).mood).toBe("thinking");
    expect(guideState(INITIAL_GUIDE_STATE, ev({ event: "case.completed" })).mood).toBe("happy");
    expect(guideState(INITIAL_GUIDE_STATE, ev({ event: "case.failed" })).mood).toBe("sad");
    expect(guideState(INITIAL_GUIDE_STATE, ev({ event: "stage.finished", stage: "verify", detail: "needs_person" })).mood).toBe("needsYou");
    expect(guideState(INITIAL_GUIDE_STATE, ev({ event: "stream.lost" })).mood).toBe("asleep");
    expect(guideState(INITIAL_GUIDE_STATE, ev({ event: "idle" })).mood).toBe("idle");
  });

  it("raises the alarm on a quarantine and keeps the lamp red until the verdict changes", () => {
    const q = run([ev({ event: "narrate", stage: "screen", what: "Screen verdict: quarantine", why: "exfiltration" })]);
    expect(q).toMatchObject({ mood: "alarmed", lamp: "alert" });
    const later = run([ev({ event: "stage.started", stage: "deliver" }), ev({ event: "idle" })], q);
    expect(later.lamp).toBe("alert");
    expect(run([ev({ event: "narrate", stage: "screen", what: "Screen verdict: clear", why: "no check fired" })], later).lamp).toBe("normal");
  });

  it("shows a bubble only from narration events, with the source", () => {
    expect(run([ev({ event: "stage.started", stage: "trigger", detail: "anything" }), ev({ event: "case.completed" })]).bubble).toBeUndefined();
    const s = guideState(INITIAL_GUIDE_STATE, ev({ event: "narrate", stage: "change", what: "Fix written", why: "phone", source: { type: "lesson", ref: "PR #41", url: "https://example.invalid/pr/41" } }));
    expect(s.bubble).toEqual({ text: "Fix written: phone", sourceLabel: "lesson PR #41", sourceUrl: "https://example.invalid/pr/41" });
  });

  it("wakes on a resume with the 'Picked up at' line", () => {
    const s = guideState(INITIAL_GUIDE_STATE, ev({ event: "case.resumed", detail: "Resumed case 3523ccf763b4 at Verify (stage 6 of 7). Skipped 5 finished stages and 22 finished steps." }));
    expect(s.mood).toBe("waking");
    expect(s.bubble?.text).toBe("Picked up at Verify (stage 6 of 7). Skipped 5 finished stages and 22 finished steps.");
  });

  it("never mutates its input", () => {
    const before = structuredClone(INITIAL_GUIDE_STATE);
    const frozen = Object.freeze({ ...INITIAL_GUIDE_STATE, segments: Object.freeze([...INITIAL_GUIDE_STATE.segments]) }) as GuideState;
    guideState(frozen, ev({ event: "stage.started", stage: "trigger" }));
    expect(INITIAL_GUIDE_STATE).toEqual(before);
  });

  it("describes each segment in words", () => {
    expect(segmentLabel(5, "running")).toBe("Stage 6 of 7, Verify: running");
  });
});
