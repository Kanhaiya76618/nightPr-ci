import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CaseCards } from "../src/case/CasesColumn.js";
import { GlimContext } from "../src/guide/glim-context.js";
import { GlimLedge } from "../src/guide/Glim.js";
import { crewSentence } from "../src/log-model.js";
import { StageGrid } from "../src/pages/StageView.js";
import { EmptyState, NO_CASES } from "../src/ui/EmptyState.js";

const render = (el: Parameters<typeof renderToStaticMarkup>[0], hidden = false): string =>
  renderToStaticMarkup(createElement(GlimContext.Provider, { value: { hidden } }, el));

describe("Glim in empty states", () => {
  it("stands next to the message, 72px tall, with the message as its bubble", () => {
    const html = render(createElement(EmptyState, { text: "Nothing here." }));
    expect(html).toMatch(/<svg class="glim-svg"[^>]*width="63" height="72"/);
    expect(html).toContain('<div class="speech speech-empty"><p>Nothing here.</p></div>');
  });

  it("shows in the empty case list with what it will do next", () => {
    const html = render(createElement(CaseCards, { ws: "petclinic-team", cases: [] }));
    expect(html).toContain("glim-svg");
    expect(html).toContain(NO_CASES.replaceAll("'", "&#x27;"));
    expect(NO_CASES).toBe("No cases yet. I'm watching night-integration; I'll pick up the next red CI run.");
  });

  it("shows in the empty Stage View", () => {
    const html = render(createElement(StageGrid, { ws: "petclinic-team", rows: [], averages: {} }));
    expect(html).toContain("glim-svg");
    expect(html).not.toContain("<table");
  });

  it("keeps the sentence but not the figure when Glim is hidden", () => {
    const html = render(createElement(EmptyState, { text: "Nothing here." }), true);
    expect(html).not.toContain("glim-svg");
    expect(html).toContain("<p>Nothing here.</p>");
  });
});

describe("Glim in the corner when no case is open", () => {
  it("sits on a ledge with the crew status in plain words", () => {
    const html = render(createElement(GlimLedge, { text: "2 workers on duty, both idle." }));
    expect(html).toMatch(/^<aside class="glim-ledge" aria-label="Glim">/);
    expect(html).toContain('class="glim-svg"');
    expect(html).toContain('class="g-ledge"');
    expect(html).toContain("2 workers on duty, both idle.");
    expect(html).not.toContain("g-leg\"");
  });

  it("is not drawn when Glim is hidden", () => {
    expect(render(createElement(GlimLedge, { text: "x" }), true)).toBe("");
  });

  it("says what the crew is doing", () => {
    expect(crewSentence([], "petclinic-team")).toBe("No worker has checked in yet. Once the crew starts, I'll keep watch over petclinic-team here.");
    expect(crewSentence([{ worker: "w1", busy: false }, { worker: "w2", busy: false }], "petclinic-team"))
      .toBe("2 workers on duty, all idle. I'm watching petclinic-team for the next case.");
    expect(crewSentence([{ worker: "w1", busy: true, ws: "petclinic-team", caseId: "abc" }, { worker: "w2", busy: false }], "petclinic-team"))
      .toBe("2 workers on duty: 1 busy (case #abc), 1 idle.");
  });
});
