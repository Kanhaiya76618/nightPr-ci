import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Brand, Logo } from "../src/ui/Logo.js";

describe("NightCrawler logo", () => {
  it("is an SVG image with an accessible name", () => {
    const html = renderToStaticMarkup(createElement(Logo, {}));
    expect(html).toMatch(/^<svg[^>]*role="img"[^>]*aria-label="NightCrawler"/);
    expect(html).toContain("<title>NightCrawler</title>");
  });

  it("draws a crescent, a pipeline line and three stage dots, one of them lit", () => {
    const html = renderToStaticMarkup(createElement(Logo, {}));
    expect(html).toContain('class="logo-moon"');
    expect(html).toContain('class="logo-line"');
    expect(html.match(/class="logo-dot( logo-dot-lit)?"/g)).toHaveLength(3);
    expect(html.match(/logo-dot-lit/g)).toHaveLength(1);
  });

  it("renders at favicon and header sizes", () => {
    expect(renderToStaticMarkup(createElement(Logo, { size: 16 }))).toMatch(/width="16" height="16"/);
    expect(renderToStaticMarkup(createElement(Logo, { size: 32 }))).toMatch(/width="32" height="32"/);
  });

  it("links home with the mark as its name and a Night/Crawler wordmark", () => {
    const html = renderToStaticMarkup(createElement(Brand, { href: "#/ws" }));
    expect(html).toMatch(/^<a class="brand" href="#\/ws">/);
    expect(html).toContain('<span class="wordmark" aria-hidden="true"><span class="wm-night">Night</span><span class="wm-crawler">Crawler</span></span>');
  });
});
