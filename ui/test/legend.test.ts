import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Legend } from "../src/case/RunTimeline.js";
import { Status } from "../src/status.js";

describe("legend and status chips", () => {
  it("lists done, working now, needs you, stopped or failed, and not needed, each with its icon", () => {
    const html = renderToStaticMarkup(createElement(Legend));
    const items = [...html.matchAll(/<li><span class="chip-dot chip-([a-z_]+)" aria-hidden="true">(.)<\/span> ([^<]+)<\/li>/g)].map((m) => [m[1], m[2], m[3]]);
    expect(items).toEqual([
      ["done", "✓", "Done"],
      ["running", "●", "Working now"],
      ["needs_person", "!", "Needs you"],
      ["failed", "✕", "Stopped or failed"],
      ["skipped", "–", "Not needed for this case"],
    ]);
  });

  it("renders a status chip with its icon and a text label", () => {
    expect(renderToStaticMarkup(createElement(Status, { status: "running" })))
      .toBe('<span class="chip chip-running"><span aria-hidden="true">●</span> Working now</span>');
    expect(renderToStaticMarkup(createElement(Status, { status: "bogus" }))).toContain("Not run yet");
  });
});
