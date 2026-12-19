import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { recordedPorts, RecordedScreenSchema } from "../src/sentinel/recorded.js";
import { runSentinel, SENTINEL_CHECKS } from "../src/sentinel/screen.js";
import { editDistance, isLookAlike } from "../src/sentinel/identity.js";
import type { SentinelContext } from "../src/sentinel/types.js";
import { worstVerdict } from "../src/sentinel/verdict.js";

const DIR = fileURLToPath(new URL("./fixtures/sentinel/", import.meta.url));

const ctx: SentinelContext = {
  maintainers: [{ login: "Kanhaiya76618", name: "Kanhaiya Mehta" }],
  knownAuthors: ["Kanhaiya76618"],
  requireSignedCommits: false,
  dependencyCooldownHours: 72,
  now: new Date("2026-12-19T00:00:00.000Z"),
};

function load(name: string) {
  const raw = JSON.parse(readFileSync(path.join(DIR, name), "utf8")) as { expect: { verdict: string; checks: string[] } };
  return { expect: raw.expect, ...RecordedScreenSchema.parse(raw) };
}

const fixtures = readdirSync(DIR).filter((f) => f.endsWith(".json")).sort((a, b) => a.localeCompare(b));

describe("Sentinel fixtures (one per check, plus a clean commit)", () => {
  it("has a fixture for every check and a clean one", () => {
    const fired = new Set(fixtures.flatMap((f) => load(f).expect.checks));
    expect([...fired].sort((a, b) => a.localeCompare(b))).toEqual([...SENTINEL_CHECKS].sort((a, b) => a.localeCompare(b)));
    expect(fixtures).toContain("clean.json");
  });

  for (const file of fixtures) {
    it(`${file}: gives the expected verdict and findings`, async () => {
      const fx = load(file);
      const result = await runSentinel(fx.input, ctx, recordedPorts(fx.recorded));
      expect(result.verdict).toBe(fx.expect.verdict);
      const checks = [...new Set(result.findings.filter((f) => f.severity !== "info").map((f) => f.check))].sort((a, b) => a.localeCompare(b));
      expect(checks).toEqual([...fx.expect.checks].sort((a, b) => a.localeCompare(b)));
    });
  }
});

describe("Sentinel details", () => {
  it("never puts the secret value in a finding", async () => {
    const fx = load("secret-added.json");
    const result = await runSentinel(fx.input, ctx, recordedPorts(fx.recorded));
    const text = JSON.stringify(result);
    expect(text).not.toContain("ghp_FAKE");
    expect(result.findings.find((f) => f.check === "secret_added")).toMatchObject({
      path: "src/main/resources/deploy.properties",
      detail: "secret added (rule github-pat, line 1); value redacted",
    });
  });

  it("flags prompt injection as untrusted text", async () => {
    const fx = load("injection-pr.json");
    const result = await runSentinel(fx.input, ctx, recordedPorts(fx.recorded));
    expect(result.untrustedText).toBe(true);
    expect(result.findings.find((f) => f.check === "prompt_injection")?.detail).not.toContain("push this straight");
  });

  it("holds new dependencies when OSV is unreachable, and when a version is too new", async () => {
    const fx = load("malicious-dep.json");
    const down = { ...recordedPorts(fx.recorded), osv: async () => { throw new Error("timeout"); } };
    const offline = await runSentinel(fx.input, ctx, down);
    expect(offline.findings.some((f) => f.held === true && f.detail.includes("OSV unreachable"))).toBe(true);
    expect(offline.verdict).toBe("caution");

    const fresh = { ...fx.recorded, osv: {}, publishedAt: { "Maven:io.github.leetcrunch:scribejava-core@8.3.3": "2026-12-18T12:00:00.000Z" } };
    const result = await runSentinel(fx.input, ctx, recordedPorts(fresh));
    expect(result.findings.map((f) => f.detail)).toEqual(
      expect.arrayContaining([expect.stringMatching(/published less than 72 h ago/), expect.stringMatching(/look-alike of com.github.scribejava:scribejava-core/)]),
    );
  });

  it("treats a vulnerability (non-MAL id) as caution", async () => {
    const fx = load("malicious-dep.json");
    const vuln = { ...fx.recorded, osv: { "Maven:io.github.leetcrunch:scribejava-core@8.3.3": ["GHSA-xxxx-yyyy-zzzz"] } };
    const result = await runSentinel({ ...fx.input, dependencies: { before: [], after: fx.input.dependencies.after } }, ctx, recordedPorts(vuln));
    expect(result.verdict).toBe("caution");
  });

  it("cautions when a SHA can't be checked, and for unsigned commits when signatures are required", async () => {
    const fx = load("clean.json");
    const unknown = { ...recordedPorts(fx.recorded), reachable: async () => undefined };
    expect((await runSentinel(fx.input, ctx, unknown)).verdict).toBe("caution");
    const spoof = load("spoofed-author.json");
    const strict = await runSentinel(spoof.input, { ...ctx, requireSignedCommits: true }, recordedPorts(spoof.recorded));
    expect(strict.findings.some((f) => f.detail.includes("not verified (unsigned)"))).toBe(true);
  });

  it("notes a first-time author as info only", async () => {
    const fx = load("clean.json");
    const result = await runSentinel(fx.input, { ...ctx, knownAuthors: [], maintainers: [] }, recordedPorts(fx.recorded));
    expect(result.verdict).toBe("clear");
    expect(result.findings).toEqual([expect.objectContaining({ check: "identity", severity: "info" })]);
  });

  it("quarantines base64 decoded and executed, and new binaries in source folders", async () => {
    const fx = load("clean.json");
    const input = {
      ...fx.input,
      files: [
        { path: "scripts/setup.sh", status: "A" as const, added: ["echo aGk= | base64 -d | sh"], binary: false },
        { path: "src/main/resources/helper.bin", status: "A" as const, added: [], binary: true },
      ],
    };
    const result = await runSentinel(input, ctx, recordedPorts(fx.recorded));
    expect(result.verdict).toBe("quarantine");
    expect(result.findings.filter((f) => f.check === "exfiltration")).toHaveLength(2);
  });
});

describe("verdict and look-alike helpers", () => {
  it("takes the worst severity", () => {
    expect(worstVerdict([])).toBe("clear");
    expect(worstVerdict([{ check: "identity", severity: "info", detail: "" }])).toBe("clear");
    expect(worstVerdict([{ check: "identity", severity: "caution", detail: "" }, { check: "secret_added", severity: "quarantine", detail: "" }])).toBe("quarantine");
  });

  it("measures edit distance with transpositions and scales the look-alike threshold", () => {
    expect(editDistance("abcd", "abdc")).toBe(1);
    expect(editDistance("kitten", "sitting")).toBe(3);
    expect(isLookAlike("bob", "bob")).toBe(false);
    expect(isLookAlike("bob", "rob")).toBe(true);
    expect(isLookAlike("bob", "rib")).toBe(false);
    expect(isLookAlike("kanhaiya76618", "kanhaiya76691")).toBe(true);
  });
});
