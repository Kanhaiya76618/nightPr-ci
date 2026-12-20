import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { STATUS_META, formatDuration, stageCell } from "../src/stage-cell.js";
import { StageCellView } from "../src/ui/StageCell.js";

describe("Stage View cell", () => {
  it("colours a finished stage green with a tick, a label and its duration", () => {
    expect(stageCell("reproduce", "done", 12_000)).toEqual({
      status: "done", className: "cell cell-done", icon: "✓", label: "Passed", duration: "12s", pulse: false,
      title: "Reproduce: Passed, 12s",
    });
  });

  it("pulses a running cell amber, and marks the other states by colour, icon and label", () => {
    expect(stageCell("verify", "running", 4_000)).toMatchObject({ className: "cell cell-running", icon: "●", label: "Running", pulse: true });
    expect(stageCell("verify", "failed", 61_000)).toMatchObject({ className: "cell cell-failed", icon: "✕", label: "Failed", duration: "1m 01s" });
    expect(stageCell("deliver", "needs_person")).toMatchObject({ className: "cell cell-needs_person", icon: "!", label: "Needs you", duration: "—" });
    expect(stageCell("investigate", "skipped")).toMatchObject({ className: "cell cell-skipped", icon: "–", label: "Skipped" });
    expect(stageCell("change", "pending")).toMatchObject({ className: "cell cell-pending", icon: "○", label: "Waiting" });
    expect(stageCell("change", "cancelled")).toMatchObject({ className: "cell cell-cancelled", icon: "⊘", label: "Cancelled" });
  });

  it("shows an unknown status as not run, never as success", () => {
    expect(stageCell("trigger", "weird")).toMatchObject({ status: "pending", label: "Waiting" });
  });

  it("gives every status its own icon and label", () => {
    const metas = Object.values(STATUS_META);
    expect(new Set(metas.map((m) => m.icon)).size).toBe(metas.length);
    expect(new Set(metas.map((m) => m.label)).size).toBe(metas.length);
  });

  it("renders the label as text next to the icon, and the title for the whole cell", () => {
    const html = renderToStaticMarkup(createElement(StageCellView, { stage: "reproduce", status: "running", durationMs: 9_500 }));
    expect(html).toMatch(/^<td class="cell cell-running pulse" title="Reproduce: Running, 9\.5s">/);
    expect(html).toContain('<span aria-hidden="true" class="cell-icon">●</span>');
    expect(html).toContain('<span class="cell-label">Running</span>');
    expect(html).toContain('<span class="cell-time">9.5s</span>');
  });
});

describe("formatDuration", () => {
  it("writes short, tabular durations", () => {
    expect(formatDuration(undefined)).toBe("—");
    expect(formatDuration(-5)).toBe("—");
    expect(formatDuration(450)).toBe("450ms");
    expect(formatDuration(9_500)).toBe("9.5s");
    expect(formatDuration(12_000)).toBe("12s");
    expect(formatDuration(65_000)).toBe("1m 05s");
    expect(formatDuration(3_720_000)).toBe("1h 02m");
  });
});
