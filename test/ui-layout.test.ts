import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(fileURLToPath(new URL("../ui/src/styles.css", import.meta.url)), "utf8");
const rule = (selector: string): string => {
  const at = css.indexOf(`\n${selector} {`);
  return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
};

describe("layout CSS", () => {
  it("sizes the Cases column from the separator, with a wide grab area, the col-resize cursor and the accent", () => {
    expect(rule(".layout")).toContain("var(--cases-w, 19rem)");
    expect(rule(".col-resizer")).toContain("cursor: col-resize");
    expect(rule(".col-resizer")).toContain("touch-action: none");
    expect(css).toMatch(/\.col-resizer:hover::before, \.col-resizer:focus-visible::before, \.col-resizer\[data-dragging="true"\]::before \{[^}]*var\(--accent\)/);
    expect(rule(".layout-resizing")).toContain("user-select: none");
  });

  it("hides the separator where the layout is one column", () => {
    const narrow = css.slice(css.indexOf("@media (max-width: 900px)"));
    expect(narrow.slice(0, narrow.indexOf("\n}"))).toMatch(/\.col-resizer \{ display: none; \}/);
  });

  it("wraps Needs you titles and reasons inside the column, long paths included, and never scrolls sideways", () => {
    expect(rule(".needs-list")).toContain("grid-template-columns: minmax(0, 1fr)");
    expect(rule(".needs-list li")).toContain("min-width: 0");
    expect(rule(".needs-list a")).toContain("overflow-wrap: anywhere");
    expect(rule(".needs-why")).toContain("overflow-wrap: anywhere");
    expect(rule(".case-list")).toContain("grid-template-columns: minmax(0, 1fr)");
    expect(rule(".cases-col")).toContain("overflow-x: hidden");
  });
});
