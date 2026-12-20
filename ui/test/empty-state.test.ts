import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EmptyState, Skeleton } from "../src/ui/EmptyState.js";
import { JobTable } from "../src/pages/Dashboard.js";
import { StageGrid } from "../src/pages/RepoPage.js";

describe("empty states", () => {
  it("say one sentence, with Glim pointing at the next action", () => {
    const html = renderToStaticMarkup(createElement(EmptyState, { text: "No cases yet tonight.", action: { href: "#/ws/console", label: "Open the live console" } }));
    expect(html).toMatch(/^<div class="empty" role="status">/);
    expect(html).toContain('<svg class="glim-point" aria-hidden="true"');
    expect(html).toContain("<p>No cases yet tonight.</p>");
    expect(html).toContain('<a class="btn" href="#/ws/console">Open the live console</a>');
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

  it("replace an empty job table", () => {
    const html = renderToStaticMarkup(createElement(JobTable, { ws: "petclinic-team", jobs: [] }));
    expect(html).toContain('class="empty"');
    expect(html).toContain("No cases yet in petclinic-team.");
    expect(html).not.toContain("<table");
  });

  it("replace an empty Stage View grid", () => {
    const html = renderToStaticMarkup(createElement(StageGrid, { ws: "petclinic-team", rows: [], averages: {} }));
    expect(html).toContain('class="empty"');
    expect(html).not.toContain("<table");
  });
});
