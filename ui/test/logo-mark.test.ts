import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Brand, LogoMark, logoState } from "../src/brand/LogoMark.js";

const mark = (props: Partial<Parameters<typeof LogoMark>[0]> = {}): string => renderToStaticMarkup(createElement(LogoMark, props));

describe("the NightCrawler mark: Glim's head", () => {
  it("is an SVG image named NightCrawler", () => {
    const html = mark();
    expect(html).toMatch(/^<svg[^>]*role="img"[^>]*aria-label="NightCrawler"/);
    expect(html).toContain("<title>NightCrawler</title>");
  });

  it("draws the tile, a tilted head with a visor and two eyes, an antenna bulb with a halo, and a pipeline of three dots", () => {
    const html = mark();
    for (const part of ["logo-tile", "logo-head", "logo-visor", "logo-antenna", "logo-bulb", "logo-halo", "logo-pipeline"]) {
      expect(html).toContain(`class="${part}`);
    }
    expect(html).toContain('transform="rotate(-6 16 15)"');
    expect(html.match(/class="logo-eye"/g)).toHaveLength(2);
    expect(html.match(/class="logo-dot logo-dot-(done|working)"/g)).toEqual(["class=\"logo-dot logo-dot-done\"", "class=\"logo-dot logo-dot-done\"", "class=\"logo-dot logo-dot-working\""]);
    expect(html).not.toContain("logo-moon");
  });

  it("keeps only the tile, the head and the eyes at 16px", () => {
    const html = mark({ size: 16 });
    expect(html).toMatch(/width="16" height="16"/);
    expect(html).toContain("logo-head");
    expect(html.match(/class="logo-eye"/g)).toHaveLength(2);
    expect(html).not.toContain("logo-pipeline");
    expect(html).not.toContain("logo-halo");
    expect(mark({ size: 32 })).toMatch(/width="32" height="32"/);
  });
});

describe("alive but quiet", () => {
  it("pulses the bulb while the crew works, turns it off when stopped, and pulses the amber dot when a case needs you", () => {
    expect(logoState({ busy: true, stopping: false, needsYou: false })).toBe("working");
    expect(logoState({ busy: true, stopping: true, needsYou: false })).toBe("stopped");
    expect(logoState({ busy: false, stopping: false, needsYou: false })).toBe("idle");
    expect(mark({ crew: "working" })).toMatch(/^<svg class="logo-mark logo-working"/);
    expect(mark({ crew: "stopped" })).toMatch(/^<svg class="logo-mark logo-stopped"/);
    expect(mark({ crew: "idle", needsYou: true })).toMatch(/^<svg class="logo-mark logo-idle logo-needs"/);
  });

  it("does not animate under reduced motion or in a hidden tab", () => {
    expect(mark({ crew: "working", still: true })).toMatch(/^<svg class="logo-mark logo-working logo-still"/);
    expect(mark({ crew: "working" })).not.toContain("logo-still");
  });
});

describe("brand", () => {
  it("links home with the mark as its name and the Night/Crawler wordmark", () => {
    const html = renderToStaticMarkup(createElement(Brand, { href: "#/ws", crew: "idle", needsYou: false, still: false }));
    expect(html).toMatch(/^<a class="brand" href="#\/ws"><svg class="logo-mark/);
    expect(html).toContain('<span class="wordmark" aria-hidden="true"><span class="wm-night">Night</span><span class="wm-crawler">Crawler</span></span>');
  });
});
