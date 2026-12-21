import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NeedsYou } from "../src/case/CasesColumn.js";

const row = (caseId: string, status: string, needsYou?: string) => ({
  caseId, title: `Case ${caseId}`, night: "2026-12-21", status, stage: null, prNumber: null, resumed: false, updatedAt: "2026-12-21T22:00:00Z",
  ...(needsYou === undefined ? {} : { needsYou }),
});

describe("Needs you list", () => {
  it("lists each case that needs a person, with the reason it stopped", () => {
    const html = renderToStaticMarkup(createElement(NeedsYou, { ws: "ws", cases: [
      row("0420a10596f5", "needs_person", "Ran out of attempts (3 of 3). Last error: boom"), row("bbbbbbbbbbbb", "failed"),
    ] }));
    expect(html).toContain("Needs you (1)");
    expect(html).toContain('href="#/ws/case/0420a10596f5"');
    expect(html).toContain("Ran out of attempts (3 of 3). Last error: boom");
    expect(html).not.toContain("bbbbbbbbbbbb");
  });

  it("shows only the link when nothing needs you", () => {
    const html = renderToStaticMarkup(createElement(NeedsYou, { ws: "ws", cases: [] }));
    expect(html).toContain("Needs you (0)");
    expect(html).not.toContain("<ul");
  });
});
