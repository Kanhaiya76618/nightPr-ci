import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../ui/src/", import.meta.url));
const tokens = readFileSync(path.join(SRC, "tokens.css"), "utf8");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? files(full) : /\.(css|tsx?)$/.test(name) ? [full] : [];
  });
}

/** Hue (0-360) and saturation (0-1) of a #rgb / #rrggbb colour. */
function hsl(hex: string): { h: number; s: number } {
  const full = hex.length === 4 ? hex.slice(1).split("").map((c) => c + c).join("") : hex.slice(1, 7);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (d !== 0) {
    if (max === r) {
      h = 60 * (((g - b) / d) % 6);
    } else if (max === g) {
      h = 60 * ((b - r) / d + 2);
    } else {
      h = 60 * ((r - g) / d + 4);
    }
  }
  return { h: (h + 360) % 360, s };
}

describe("design tokens", () => {
  it("define the dark-grey palette, the lantern accent and the status colours (dark is the default)", () => {
    const root = tokens.slice(tokens.indexOf(":root"), tokens.indexOf("}", tokens.indexOf(":root")));
    for (const [name, value] of [
      ["--bg", "#141414"], ["--surface", "#1c1c1c"], ["--raised", "#242424"], ["--border", "#2e2e2e"], ["--text", "#e8e8e8"],
      ["--muted", "#9b9b9b"], ["--accent", "#f5c84c"], ["--done", "#3fb950"], ["--working", "#d29922"], ["--failed", "#f85149"],
    ] as const) {
      expect(root).toContain(`${name}: ${value};`);
    }
    expect(tokens).toContain('[data-theme="light"]');
  });

  it("use no purple, violet, blue or navy anywhere in the UI source", () => {
    const offenders = files(SRC).flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g)]
        .map((m) => m[0])
        .filter((hex) => {
          const { h, s } = hsl(hex);
          return s >= 0.15 && h >= 190 && h <= 330;
        })
        .map((hex) => `${path.relative(SRC, file)}: ${hex}`),
    );
    expect(offenders).toEqual([]);
  });

  it("keep colour values in the tokens file only", () => {
    const outside = files(SRC).filter((f) => f.endsWith(".css") && !f.endsWith("tokens.css"))
      .flatMap((f) => [...readFileSync(f, "utf8").matchAll(/#[0-9a-fA-F]{3,6}\b/g)].map((m) => `${path.basename(f)}: ${m[0]}`));
    expect(outside).toEqual([]);
  });
});
