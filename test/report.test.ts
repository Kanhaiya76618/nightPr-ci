import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import type { LogLine } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { deliverReport } from "../src/report/deliver.js";
import { buildReport, caseTitles, repoLookup, summarizeCases } from "../src/report/report.js";

function line(caseId: string, over: Partial<LogLine>): LogLine {
  return {
    ts: "2026-12-19T22:13:00.000Z", ws: "team-a", night: "2026-12-19", caseId, agent: "x", stage: null, step: null,
    event: "step.finished", detail: "", costUsd: 0, idempotentSkip: false, resumed: false, ...over,
  };
}

const narrate = (caseId: string, stage: string, what: string, why: string): LogLine => line(caseId, { event: "narrate", stage, what, why });

const night: LogLine[] = [
  line("aaaaaaaaaaaa", { event: "case.enqueued", detail: "Owner tests fail" }),
  narrate("aaaaaaaaaaaa", "screen", "Screen verdict: clear", "no check fired"),
  narrate("aaaaaaaaaaaa", "investigate", "Night Bisect: first bad commit c3d4e5f", "2 probes"),
  line("aaaaaaaaaaaa", { event: "case.resumed", detail: "Resumed case aaaaaaaaaaaa at Verify (stage 6 of 7).", costUsd: 0.4 }),
  narrate("aaaaaaaaaaaa", "deliver", "Case written", "PR #3 merged into night-integration; waiting for a person to review"),
  narrate("bbbbbbbbbbbb", "screen", "Screen verdict: quarantine", "exfiltration: reads credentials"),
  narrate("bbbbbbbbbbbb", "deliver", "Case written", "quarantined by Screen: nothing from it ran (Security section, Needs you)"),
  narrate("cccccccccccc", "deliver", "Case written", "PR #4 stays a draft (promotion: reject): Needs you"),
  line("dddddddddddd", { event: "case.failed", detail: "Tirion ended with budget_cap" }),
  narrate("eeeeeeeeeeee", "deliver", "Case written", "could not reproduce: all test runs passed"),
];

describe("morning report", () => {
  it("summarizes each case from the log", () => {
    const s = summarizeCases(night);
    expect(s.map((c) => c.outcome)).toEqual(["fixed", "quarantined", "parked", "failed", "not_reproduced"]);
    expect(s[0]).toMatchObject({ title: "Owner tests fail", prNumber: 3, culprit: "c3d4e5f" });
    expect(s[1]?.securityWhy).toBe("Screen verdict: quarantine: exfiltration: reads credentials");
  });

  it("puts what went wrong first and ends with durability", () => {
    const text = buildReport({ workspaceId: "team-a", night: "2026-12-19", lines: night, budgetUsd: 8, duplicates: 0 });
    const order = ["🌙", "❌ What went wrong", "🛡️ Security", "⚠️ Needs you", "✅ Fixed", "ℹ️", "🔁 Durability"].map((h) => text.indexOf(h));
    expect(order.every((i, n) => i >= 0 && (n === 0 || i > (order[n - 1] ?? 0)))).toBe(true);
    expect(text).toContain("5 case(s) · $0.40 of $8.00 budget · 1 resume(s)");
    expect(text).toContain("Owner tests fail (bisect: first bad commit c3d4e5f) → PR #3");
    expect(text).toContain("Nothing from it ran.");
    expect(text).toContain("duplicates: 0");
  });

  it("writes headings and bullets, and says each reason once", () => {
    const text = buildReport({ workspaceId: "w", night: "n", budgetUsd: 8, lines: [
      line("cccccccccccc", { event: "case.enqueued", detail: "Compare strings with equals()." }),
      narrate("cccccccccccc", "deliver", "Case written", "PR #4 stays a draft (promotion: reject): Needs you: cloud_gate failed"),
    ] });
    expect(text).toContain("## ⚠️ Needs you\n- Compare strings with equals(): cloud_gate failed → PR #4");
  });

  it("leaves out a case that only had repeat alerts skipped", () => {
    const text = buildReport({ workspaceId: "team-a", night: "2026-12-19", lines: [...night, line("ffffffffffff", { event: "case.deduped" })], budgetUsd: 8 });
    expect(text).toContain("5 case(s)");
    expect(text).not.toContain("ffffffffffff");
  });

  it("names a case queued on an earlier night by its title", () => {
    const titles = caseTitles([line("cccccccccccc", { event: "case.enqueued", detail: "Visit form fails" })]);
    const text = buildReport({ workspaceId: "team-a", night: "2026-12-19", lines: night, budgetUsd: 8, titles });
    expect(text).toContain("Visit form fails: PR #4 stays a draft");
  });

  it("says model spend was not recorded instead of claiming $0.00", () => {
    const free = night.map((l) => ({ ...l, costUsd: 0 }));
    const text = buildReport({ workspaceId: "team-a", night: "2026-12-19", lines: free, budgetUsd: 8 });
    expect(text).toContain("5 case(s) · model spend not recorded · 1 resume(s)");
  });

  it("prints no duplicate count when nothing counted duplicates", () => {
    expect(buildReport({ workspaceId: "team-a", night: "2026-12-19", lines: night, budgetUsd: 8 })).not.toContain("duplicates");
  });

  it("links every PR number to that pull request on GitHub", () => {
    const titles = caseTitles([line("cccccccccccc", { event: "case.enqueued", detail: "Review PR #12: Add pets page" })]);
    const text = buildReport({ workspaceId: "team-a", night: "2026-12-19", lines: night, budgetUsd: 8, titles, repoOf: () => "o/r" });
    expect(text).toContain("Owner tests fail (bisect: first bad commit c3d4e5f) → [PR #3](https://github.com/o/r/pull/3)");
    expect(text).toContain("Review [PR #12](https://github.com/o/r/pull/12): Add pets page: [PR #4](https://github.com/o/r/pull/4) stays a draft");
    expect(text).not.toMatch(/(?<!\[)PR #\d/);
  });

  it("leaves PR numbers as text when the case's repo is not known", () => {
    const text = buildReport({ workspaceId: "team-a", night: "2026-12-19", lines: night, budgetUsd: 8, repoOf: () => undefined });
    expect(text).toContain("→ PR #3");
    expect(text).not.toContain("https://");
  });

  it("finds a case's repo from its queue entry, or the workspace's only repo", () => {
    const repos = [{ name: "web", github: "o/web" }, { name: "api", github: "o/api" }];
    const lookup = repoLookup(repos, new Map([["aaaaaaaaaaaa", "api"], ["bbbbbbbbbbbb", "gone"]]));
    expect(lookup("aaaaaaaaaaaa")).toBe("o/api");
    expect(lookup("bbbbbbbbbbbb")).toBeUndefined();
    expect(lookup("cccccccccccc")).toBeUndefined();
    expect(repoLookup([{ name: "web", github: "o/web" }], new Map())("cccccccccccc")).toBe("o/web");
  });

  it("says so in one line when nothing happened", () => {
    expect(buildReport({ workspaceId: "w", night: "n", lines: [], budgetUsd: 8, duplicates: 0 })).toMatch(/Nothing needed doing tonight\.$/);
  });

  it("delivers the markdown once, even when asked again", async () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-report-")));
    const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
    const input = { paths, journal, workspaceId: "team-a", night: "2026-12-19", markdown: "# report\n" };
    const first = await deliverReport(input);
    const second = await deliverReport(input);
    journal.close();
    expect(first.skipped).toBe(false);
    expect(second.skipped).toBe(true);
    expect(readFileSync(first.file, "utf8")).toBe("# report\n");
    expect(first.file).toMatch(/reports\/team-a\/2026-12-19\.md$/);
  });
});
