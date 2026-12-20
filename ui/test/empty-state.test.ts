import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EmptyState, Skeleton } from "../src/ui/EmptyState.js";
import { CaseCards } from "../src/case/CasesColumn.js";
import { StageGrid } from "../src/pages/StageView.js";

describe("empty states", () => {
  it("say one plain sentence and what to do next", () => {
    const html = renderToStaticMarkup(createElement(EmptyState, { text: "No cases yet tonight.", action: { href: "#/ws/console", label: "Open the live console" } }));
    expect(html).toMatch(/^<div class="empty" role="status">/);
    expect(html).toContain('<div class="speech speech-empty"><p>No cases yet tonight.</p><a class="btn" href="#/ws/console">Open the live console</a></div>');
  });

  it("work without an action", () => {
    const html = renderToStaticMarkup(createElement(EmptyState, { text: "Nothing here." }));
    expect(html).toContain("<p>Nothing here.</p>");
    expect(html).not.toContain("<a ");
  });

  it("use a skeleton while loading, never a blank page", () => {
    const html = renderToStaticMarkup(createElement(Skeleton, { rows: 3 }));
    expect(html).toMatch(/^<div class="skeleton" aria-busy="true" role="status"><span class="sr-only">Loading…<\/span>/);
    expect(html.match(/class="skeleton-row"/g)).toHaveLength(3);
  });

  it("replace an empty case list", () => {
    const html = renderToStaticMarkup(createElement(CaseCards, { ws: "petclinic-team", cases: [] }));
    expect(html).toContain('class="empty"');
    expect(html).toContain("No cases yet. I&#x27;m watching night-integration");
    expect(html).toContain('href="#/petclinic-team/console"');
    expect(html).not.toContain("<ul");
  });

  it("replace an empty Stage View grid", () => {
    const html = renderToStaticMarkup(createElement(StageGrid, { ws: "petclinic-team", rows: [], averages: {} }));
    expect(html).toContain('class="empty"');
    expect(html).not.toContain("<table");
  });
});
