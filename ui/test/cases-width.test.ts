import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NeedsYou } from "../src/case/CasesColumn.js";
import {
  CASES_WIDTH_KEY, CASES_WIDTH_STEP_PX, casesBounds, clampWidth, dragWidth, keyWidth, readWidth,
} from "../src/cases-width.js";
import { ColumnResizer } from "../src/ui/ColumnResizer.js";

const REM = 16;
const wide = casesBounds(1600, REM);

describe("Cases column width", () => {
  it("is 19rem by default, at least 14rem and at most half the window", () => {
    expect(wide).toEqual({ min: 224, max: 800, initial: 304 });
    expect(clampWidth(100, wide)).toBe(224);
    expect(clampWidth(5000, wide)).toBe(800);
    expect(clampWidth(400.4, wide)).toBe(400);
  });

  it("never goes below 14rem, even when half the window is less, and the default fits in it", () => {
    expect(casesBounds(400, REM)).toEqual({ min: 224, max: 224, initial: 224 });
    expect(casesBounds(560, REM)).toEqual({ min: 224, max: 280, initial: 280 });
  });

  it("reads only a stored number, and clamps it again to the window it is in now", () => {
    expect(readWidth(null, wide)).toBe(304);
    for (const bad of ["", "abc", "NaN", "Infinity", "-5", "1e999", "300px", " "]) {
      expect(readWidth(bad, wide)).toBe(304);
    }
    expect(readWidth("500", wide)).toBe(500);
    expect(readWidth("500", casesBounds(800, REM))).toBe(400);
    expect(readWidth("10", wide)).toBe(224);
    expect(CASES_WIDTH_KEY).toBe("nc-cases-width");
  });

  it("follows the pointer from where the drag started, within the limits", () => {
    expect(dragWidth({ width: 304, x: 304 }, 404, wide)).toBe(404);
    expect(dragWidth({ width: 304, x: 304 }, 0, wide)).toBe(224);
    expect(dragWidth({ width: 304, x: 304 }, 2000, wide)).toBe(800);
  });

  it("moves with the arrow keys, jumps to the limits with Home and End, and goes back to the default with Enter", () => {
    expect(keyWidth("ArrowRight", 304, wide)).toBe(304 + CASES_WIDTH_STEP_PX);
    expect(keyWidth("ArrowLeft", 304, wide)).toBe(304 - CASES_WIDTH_STEP_PX);
    expect(keyWidth("ArrowLeft", 230, wide)).toBe(224);
    expect(keyWidth("Home", 500, wide)).toBe(224);
    expect(keyWidth("End", 500, wide)).toBe(800);
    expect(keyWidth("Enter", 500, wide)).toBe(304);
    expect(keyWidth("a", 500, wide)).toBeUndefined();
  });
});

describe("the separator", () => {
  it("is a focusable vertical separator that says its value and limits", () => {
    const html = renderToStaticMarkup(createElement(ColumnResizer, { width: 304, bounds: wide, onWidth: () => undefined, onDone: () => undefined }));
    expect(html).toMatch(/^<div /);
    for (const attr of [
      'role="separator"', 'aria-orientation="vertical"', 'aria-label="Resize the Cases column"',
      'aria-valuenow="304"', 'aria-valuemin="224"', 'aria-valuemax="800"', 'tabindex="0"', 'class="col-resizer"',
    ]) {
      expect(html).toContain(attr);
    }
  });
});

describe("Needs you", () => {
  it("keeps the whole reason, with file names for long paths and the full text in the tooltip", () => {
    const path = "src/main/java/org/springframework/samples/petclinic/owner/OwnerControllerWithAVeryLongName.java";
    const html = renderToStaticMarkup(createElement(NeedsYou, { ws: "ws", cases: [{
      caseId: "0420a10596f5", title: `Fix ${path}`, night: "2026-12-21", status: "needs_person", stage: null, prNumber: null,
      resumed: false, updatedAt: "2026-12-21T22:00:00Z", needsYou: `the tests could not run: ${path}`,
    }] }));
    const file = "OwnerControllerWithAVeryLongName.java";
    expect(html).toContain(`>Fix ${file}</a>`);
    expect(html).toContain(`>the tests could not run: ${file}</p>`);
    // The full paths stay one hover away.
    expect(html).toContain(`title="Fix ${path}"`);
    expect(html).toContain(`title="the tests could not run: ${path}"`);
  });
});
