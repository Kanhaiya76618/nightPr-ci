import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const file = (rel: string): string => fileURLToPath(new URL(`../ui/${rel}`, import.meta.url));

describe("brand files", () => {
  it("ship a favicon of Glim's head: tile, head and two yellow eyes, no pipeline line and no halo", () => {
    expect(existsSync(file("public/favicon.svg"))).toBe(true);
    const svg = readFileSync(file("public/favicon.svg"), "utf8");
    expect(svg).toContain('aria-label="NightCrawler"');
    expect(svg.match(/fill="#f5c84c"/g)).toHaveLength(2);
    expect(svg).not.toMatch(/<line|pipeline|halo|opacity/);
    expect(svg).not.toMatch(/M14\.56 3\.08/);
  });

  it("ship the 512px PNG and the 1200x630 share image", () => {
    for (const [png, w, h] of [["public/brand/logo-512.png", 512, 512], ["public/brand/og-image.png", 1200, 630]] as const) {
      const bytes = readFileSync(file(png));
      expect(bytes.subarray(1, 4).toString("ascii")).toBe("PNG");
      expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([w, h]);
    }
    expect(readFileSync(file("public/brand/og-image.svg"), "utf8")).toContain("Your overnight CI crew");
  });
});
