import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/load.js";
import { packageRoot } from "../src/paths.js";

function file(contents: string): string {
  const f = path.join(mkdtempSync(path.join(tmpdir(), "nc-config-")), "nightcrawler.yml");
  writeFileSync(f, contents);
  return f;
}

describe("loadConfig", () => {
  it("loads the repository's nightcrawler.yml", () => {
    const config = loadConfig(path.join(packageRoot(), "nightcrawler.yml"));
    expect(config.workspaces.map((w) => w.id)).toEqual(["petclinic-team", "crew-self"]);
    expect(config.crew.workers).toBe(2);
  });

  it("fills defaults for a minimal workspace", () => {
    const config = loadConfig(file("workspaces:\n  - id: team-a\n"));
    expect(config.crew.apiPort).toBe(8787);
    expect(config.workspaces[0]).toMatchObject({ id: "team-a", weight: 1, maxConcurrentCases: 2, repos: [] });
  });

  it("reports a missing file or broken YAML as unreadable", () => {
    expect(() => loadConfig(path.join(tmpdir(), "does-not-exist-nc.yml"))).toThrow(/cannot read/);
    expect(() => loadConfig(file("workspaces: ["))).toThrow(/cannot read/);
  });

  it("rejects invalid ids, unknown keys and duplicate workspaces", () => {
    expect(() => loadConfig(file("workspaces:\n  - id: Bad_Id\n"))).toThrow(/is not valid/);
    expect(() => loadConfig(file("workspaces:\n  - id: a\n    extra: 1\n"))).toThrow(/is not valid/);
    expect(() => loadConfig(file("workspaces:\n  - id: a\n  - id: a\n"))).toThrow(/duplicate workspace id a/);
    expect(() => loadConfig(file("workspaces: []\n"))).toThrow(/is not valid/);
  });

  it("accepts secrets only as environment variable names", () => {
    expect(() => loadConfig(file("workspaces:\n  - id: a\n    secrets: { githubToken: ghp_value }\n"))).toThrow(/is not valid/);
  });
});
