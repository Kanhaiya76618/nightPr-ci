import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateFix, removesAssertion } from "../src/verify/evaluate.js";
import { decide, type GateResult } from "../src/verify/promotion.js";
import { newIssues, parseAnalysis, runSonarCheck, type SonarIssue } from "../src/verify/sonar-check.js";
import { sonarCloudClient, waitForCloudGate, type SonarCloudClient } from "../src/verify/sonar-cloud.js";

const issue = (rule: string, severity = "MAJOR", message = "m"): SonarIssue => ({ rule, message, severity });

describe("Sonar check (Gate 4)", () => {
  it("finds issues new on the fix by rule and message, counting repeats", () => {
    expect(newIssues([issue("S1"), issue("S2")], [issue("S1"), issue("S1"), issue("S3")])).toEqual([issue("S1"), issue("S3")]);
  });

  it("fails on a major new issue, passes on minor ones, and skips when the server fails", async () => {
    const files = [{ path: "A.java", base: "old", fix: "new" }, { path: "B.java", base: undefined, fix: "b" }];
    const analyze = async (_f: string, c: string) => (c === "new" ? [issue("S100", "MAJOR", "bad")] : c === "b" ? [issue("S200", "MINOR")] : []);
    expect(await runSonarCheck(files, analyze)).toMatchObject({ status: "failed", reason: "S100 in A.java: bad" });
    expect(await runSonarCheck(files.slice(1), analyze)).toMatchObject({ status: "passed", reason: "1 minor new issue(s)" });
    expect(await runSonarCheck(files, async () => { throw new Error("no docker"); })).toMatchObject({ status: "skipped" });
  });

  it("parses the tool's JSON answer", () => {
    expect(parseAnalysis(JSON.stringify({ issues: [{ ruleKey: "java:S1", message: "x", severity: "CRITICAL" }, { rule: "r", message: "y" }] }))).toEqual([
      { rule: "java:S1", message: "x", severity: "CRITICAL" },
      { rule: "r", message: "y", severity: "MINOR" },
    ]);
  });

  it("reads the current server's primaryMessage, so a real finding fails the check instead of skipping it", async () => {
    const answer = JSON.stringify({ issues: [{ ruleKey: "java:S4973", primaryMessage: "Strings should be compared using equals().", severity: "MAJOR" }], issueCount: 1 });
    const result = await runSonarCheck([{ path: "A.java", base: undefined, fix: "class A {}" }], async () => parseAnalysis(answer));
    expect(result.status).toBe("failed");
    expect(result.reason).toContain("java:S4973 in A.java: Strings should be compared using equals().");
  });
});

function cloud(answers: unknown[]): SonarCloudClient & { calls: string[] } {
  const calls: string[] = [];
  return { calls, get: async (p: string) => { calls.push(p); return answers.shift(); } };
}

const SHA = "5e1d0c93b7a2f4e6d8c0b1a3f5e7d9c2b4a6f8e0";
const q = { projectKey: "Kanhaiya76618_spring-petclinic-night", prNumber: 7, headSha: SHA };

describe("SonarQube Cloud PR gate (Gate 5)", () => {
  it("waits for the analysis at the head SHA with backoff, then reads the gate", async () => {
    const c = cloud([
      { pullRequests: [{ key: "7", commit: { sha: "old" }, analysisDate: "x" }] },
      { pullRequests: [{ key: "7", commit: { sha: SHA }, analysisDate: "y" }] },
      { projectStatus: { status: "OK", conditions: [] } },
    ]);
    const sleeps: number[] = [];
    const result = await waitForCloudGate(c, q, async (ms) => { sleeps.push(ms); });
    expect(result.status).toBe("passed");
    expect(sleeps).toEqual([5_000]);
    expect(c.calls[2]).toBe("/api/qualitygates/project_status?projectKey=Kanhaiya76618_spring-petclinic-night&pullRequest=7");
  });

  it("reports failed conditions", async () => {
    const c = cloud([
      { pullRequests: [{ key: "7", commit: { sha: SHA }, analysisDate: "y" }] },
      { projectStatus: { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_coverage", actualValue: "41" }, { status: "OK", metricKey: "x" }] } },
    ]);
    expect(await waitForCloudGate(c, q, async () => undefined)).toEqual({ status: "failed", reason: "SonarQube Cloud PR gate ERROR", failedConditions: ["new_coverage=41"] });
  });

  it("times out instead of passing when the analysis never arrives", async () => {
    const c = { get: async () => ({ pullRequests: [] }) };
    const sleeps: number[] = [];
    const result = await waitForCloudGate(c, q, async (ms) => { sleeps.push(ms); }, 40_000);
    expect(result.status).toBe("timed_out");
    expect(sleeps).toEqual([5_000, 10_000, 20_000]);
  });

  it("sends a Bearer token and fails on HTTP errors", async () => {
    let auth = "";
    const ok = (async (_u: string, init: RequestInit) => { auth = (init.headers as Record<string, string>)["authorization"] ?? ""; return Response.json({ a: 1 }); }) as unknown as typeof fetch;
    expect(await sonarCloudClient("squ_x", ok).get("/api/x")).toEqual({ a: 1 });
    expect(auth).toBe("Bearer squ_x");
    const bad = (async () => new Response("", { status: 429 })) as unknown as typeof fetch;
    await expect(sonarCloudClient("t", bad).get("/api/x?y=1")).rejects.toThrow(/\/api\/x answered HTTP 429/);
  });
});

const cs = (files: { path: string; added: number; removed: number; status?: "A" | "M" | "D"; addedLines?: string[] }[]) => ({ baseSha: "a50bfb6", headSha: SHA, files });

describe("eval (Gate 6)", () => {
  it("passes a small fix to the suspect file that leaves tests alone", () => {
    const r = evaluateFix({ changeSet: cs([{ path: "src/main/Owner.java", added: 3, removed: 0 }]), suspectFiles: ["Owner.java"], lessons: [], maxDiffLines: 200 }, 0.7);
    expect(r).toMatchObject({ score: 1, passed: true, grader: "nightcrawler-eval" });
  });

  it("fails a fix that weakens an existing test, whatever the score", () => {
    const r = evaluateFix({ changeSet: cs([{ path: "src/main/Owner.java", added: 1, removed: 0 }, { path: "src/test/OwnerTests.java", added: 0, removed: 2, status: "M" }]), suspectFiles: [], lessons: [], maxDiffLines: 200 }, 0.7);
    expect(r.passed).toBe(false);
    expect(r.questions.find((x) => x.id === "tests_intact")?.reason).toBe("removes lines from an existing test");
  });

  it("lowers the score for a fix elsewhere and a big diff", () => {
    const r = evaluateFix({ changeSet: cs([{ path: "src/main/Vet.java", added: 120, removed: 0 }]), suspectFiles: ["Owner.java"], lessons: [{ kind: "convention", text: "t", files: ["Owner.java"], sourcePrs: [1], confidence: 1, status: "proposed" }], maxDiffLines: 200 }, 0.7);
    expect(r.score).toBe(0.5);
    expect(r.passed).toBe(false);
    expect(removesAssertion(["  assertThat(x)"])).toBe(true);
  });
});

describe("proof receipt and decidePromotion", () => {
  const gates = (status: GateResult["status"]): GateResult[] => [
    { id: "guard", status: "passed", detail: "diff ok" },
    { id: "tests_x3", status, detail: "3 runs" },
    { id: "sonar_check", status: "skipped", detail: "server down" },
  ];

  it("promotes when the gates pass and records the decision in a valid chain", () => {
    const ledgerFile = path.join(mkdtempSync(path.join(tmpdir(), "nc-promo-")), "ws.jsonl");
    const out = decide({ ledgerFile, caseId: "0123456789ab", branch: "nightcrawler/0123456789ab", gates: gates("passed") });
    expect(out.decision).toBe("promote");
    expect(out.receipt.checks.find((c) => c.id === "sonar_check")?.status).toBe("skipped");
    expect(readFileSync(ledgerFile, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("refuses when a gate failed", () => {
    const ledgerFile = path.join(mkdtempSync(path.join(tmpdir(), "nc-promo-")), "ws.jsonl");
    expect(decide({ ledgerFile, caseId: "0123456789ab", branch: "b", gates: gates("failed") }).decision).not.toBe("promote");
  });
});
