import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GlimDeskView } from "../src/guide/GlimDesk.js";
import { GlimFigure, GLIM_POSES } from "../src/guide/Glim.js";
import { GlimContext } from "../src/guide/glim-context.js";
import { crewStateOf, deskMood, deskMotion, type CrewState } from "../src/guide/glim-pose.js";
import type { LogLine } from "../src/log-model.js";

const NOW = Date.parse("2026-12-21T23:00:00.000Z");
const NIGHT = new Date(2026, 11, 21, 23, 0, 0);
const DAY = new Date(2026, 11, 21, 14, 0, 0);

const quiet: CrewState = { stopping: false, needsYou: false, latestFailed: false, reportReady: false };
const held: CrewState = { ...quiet, held: { caseId: "abc", stage: "reproduce" } };

const line = (event: string, over: Partial<LogLine> = {}): LogLine => ({
  ts: "2026-12-21T22:59:58.000Z", ws: "ws", night: "2026-12-21", caseId: "abc", agent: "Reproducer", stage: null, step: null, event, detail: "", ...over,
});

describe("deskMood: only real crew state", () => {
  it("types on the held case and shows its stage on the screen", () => {
    expect(deskMood(held, NOW, NIGHT)).toMatchObject({ mood: "working", pose: "type", screen: "code", screenText: "Reproduce", label: "Glim is typing: working on Reproduce" });
  });

  it("gives a thumbs-up for 2 s after a real stage pass, then types again", () => {
    const passed = { ...held, lastPass: { stage: "screen", at: NOW - 1_000 } };
    expect(deskMood(passed, NOW, NIGHT)).toMatchObject({ mood: "passed", pose: "cheer", label: "Glim gives a thumbs-up: Screen passed" });
    expect(deskMood(passed, NOW + 1_500, NIGHT).mood).toBe("working");
  });

  it("leans back with a red ! when the latest case failed", () => {
    expect(deskMood({ ...quiet, latestFailed: true }, NOW, NIGHT)).toMatchObject({ mood: "failed", pose: "lean-back", screen: "alert" });
  });

  it("stands and waves when a case needs you", () => {
    expect(deskMood({ ...quiet, needsYou: true }, NOW, NIGHT)).toMatchObject({ mood: "needsYou", pose: "wave" });
  });

  it("sips coffee when idle, watching the moon at night", () => {
    expect(deskMood(quiet, NOW, NIGHT)).toMatchObject({ mood: "idle", pose: "sip", window: "night", label: "Glim sips coffee and watches the moon" });
    expect(deskMood(quiet, NOW, DAY)).toMatchObject({ mood: "idle", window: "day", label: "Glim sips coffee" });
  });

  it("closes the laptop, dims the lamp and sits still when the crew is stopped", () => {
    expect(deskMood({ ...quiet, stopping: true }, NOW, NIGHT)).toMatchObject({ mood: "stopped", pose: "sit", laptop: "closed", lamp: "dim" });
  });

  it("follows stopped > needs you > failed > working > idle", () => {
    const all: CrewState = { stopping: true, needsYou: true, latestFailed: true, reportReady: true, held: { caseId: "abc", stage: "verify" } };
    expect(deskMood(all, NOW, NIGHT).mood).toBe("stopped");
    expect(deskMood({ ...all, stopping: false }, NOW, NIGHT).mood).toBe("needsYou");
    expect(deskMood({ ...all, stopping: false, needsYou: false }, NOW, NIGHT).mood).toBe("failed");
    expect(deskMood({ ...all, stopping: false, needsYou: false, latestFailed: false }, NOW, NIGHT).mood).toBe("working");
    expect(deskMood({ ...quiet }, NOW, NIGHT).mood).toBe("idle");
  });

  it("shows the sunrise and the report card only when a morning report exists", () => {
    expect(deskMood(quiet, NOW, DAY)).toMatchObject({ window: "day", reportCard: false });
    expect(deskMood({ ...quiet, reportReady: true }, NOW, DAY)).toMatchObject({ mood: "report", pose: "stretch", window: "sunrise", reportCard: true });
    expect(deskMood({ ...held, reportReady: true }, NOW, DAY).window).not.toBe("sunrise");
  });
});

describe("crewStateOf: built from the API and the stream", () => {
  const cases = [{ caseId: "abc", status: "running", updatedAt: "2026-12-21T22:59:00Z" }];

  it("never says a worker holds a case without a lease line", () => {
    const s = crewStateOf({ lines: [line("stage.started", { stage: "reproduce" })], cases, stopping: false, reportReady: false });
    expect(s.held).toBeUndefined();
    expect(deskMood(s, NOW, NIGHT).mood).toBe("idle");
  });

  it("reads the held case, its stage and the last real stage pass", () => {
    const s = crewStateOf({
      lines: [
        line("case.leased", { agent: "w1" }), line("stage.started", { stage: "screen" }),
        line("stage.finished", { stage: "screen", detail: "done", ts: "2026-12-21T22:59:59.000Z" }), line("stage.started", { stage: "reproduce" }),
      ],
      cases, stopping: false, reportReady: false,
    });
    expect(s.held).toEqual({ caseId: "abc", stage: "reproduce" });
    expect(s.lastPass).toEqual({ stage: "screen", at: Date.parse("2026-12-21T22:59:59.000Z") });
    const done = crewStateOf({ lines: [line("case.leased", { agent: "w1" }), line("case.completed")], cases, stopping: false, reportReady: false });
    expect(done.held).toBeUndefined();
  });

  it("reads needs you from any case and failed from the latest one", () => {
    const s = crewStateOf({ lines: [], stopping: false, reportReady: false, cases: [
      { caseId: "a", status: "failed", updatedAt: "2026-12-21T10:00:00Z" }, { caseId: "b", status: "done", updatedAt: "2026-12-21T11:00:00Z" },
    ] });
    expect(s).toMatchObject({ latestFailed: false, needsYou: false });
    expect(crewStateOf({ lines: [], stopping: false, reportReady: false, cases: [{ caseId: "a", status: "needs_person", updatedAt: "x" }] }).needsYou).toBe(true);
  });
});

describe("desk motion", () => {
  it("is off under reduced motion, paused in a hidden tab, and calm after 60 s with no change", () => {
    expect(deskMotion({ reducedMotion: true, hidden: false, sinceChangeMs: 0 })).toBe("off");
    expect(deskMotion({ reducedMotion: false, hidden: true, sinceChangeMs: 0 })).toBe("paused");
    expect(deskMotion({ reducedMotion: false, hidden: false, sinceChangeMs: 61_000 })).toBe("calm");
    expect(deskMotion({ reducedMotion: false, hidden: false, sinceChangeMs: 5_000 })).toBe("full");
  });
});

const render = (el: ReactElement, hidden = false): string => renderToStaticMarkup(createElement(GlimContext.Provider, { value: { hidden } }, el));

describe("the desk scene", () => {
  const view = (state: CrewState, motion: "full" | "off" = "full") =>
    createElement(GlimDeskView, { mood: deskMood(state, NOW, NIGHT), motion, now: NIGHT, reportHref: "#/ws/report" });

  it("is one labelled image, a small inline SVG, with the bubble as the only live region", () => {
    const html = render(view(held));
    const scene = /<svg class="desk-svg"[\s\S]*<\/svg><span class="desk-mini"/.exec(html)?.[0] ?? "";
    expect(scene).toContain('role="img"');
    expect(scene).toContain('aria-label="Glim is typing: working on Reproduce"');
    expect(scene.length).toBeLessThan(10_240);
    expect(html.match(/aria-live=/g)).toHaveLength(1);
    expect(html).toMatch(/<p class="speech desk-say" aria-live="polite">Working on Reproduce\.<\/p>/);
    expect(scene).toContain(">Reproduce</text>");
  });

  it("marks the motion state, so reduced motion and a hidden tab stop the animation", () => {
    expect(render(view(held, "off"))).toContain("desk desk-motion-off");
    expect(render(view(held))).toContain("desk desk-motion-full");
  });

  it("shows a clickable report card only when the report exists", () => {
    expect(render(view({ ...quiet, reportReady: true }))).toContain('href="#/ws/report"');
    expect(render(view(quiet))).not.toContain('href="#/ws/report"');
  });

  it("is not drawn when Glim is hidden", () => {
    expect(render(view(held), true)).toBe("");
  });
});

describe("one Glim figure, many poses", () => {
  it("draws every pose from the same parts", () => {
    expect(GLIM_POSES).toEqual(["stand", "hop", "sit", "type", "sip", "wave", "cheer", "lean-back", "stretch"]);
    for (const pose of GLIM_POSES) {
      const html = renderToStaticMarkup(createElement(GlimFigure, { pose }));
      for (const part of ["g-body", "g-visor", "g-eye", "g-arm"]) {
        expect(html).toContain(part);
      }
    }
    expect(renderToStaticMarkup(createElement(GlimFigure, { pose: "stand" }))).toContain("g-leg");
  });
});
