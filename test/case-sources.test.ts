import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWorkQueue } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { CaseQueue } from "../src/queue/case-queue.js";
import { candidatePayload, enqueueCandidates, pollRepo, type CaseCandidate } from "../src/schedule/sources.js";
import { ConfigSchema } from "../src/schemas/config.js";
import { caseId, signatureFor } from "../src/store/fingerprint.js";
import { readLog } from "./helpers.js";

const config = ConfigSchema.parse({ workspaces: [
  { id: "team-a", repos: [{ name: "pet", github: "o/r", sonar: { organization: "org", projectKey: "o_r", gate: "required" } }] },
  { id: "team-b", repos: [{ name: "pet", github: "o/r" }] },
] });
const repoA = config.workspaces[0]!.repos[0]!;
const repoB = config.workspaces[1]!.repos[0]!;
const NOW = new Date("2026-12-19T18:00:00Z");

function github(routes: Record<string, unknown>) {
  const seen: string[] = [];
  return { seen, getJson: async (p: string) => { seen.push(p); return routes[p]; } };
}

const routes = {
  "/repos/o/r/branches/night-integration": { name: "night-integration", commit: { sha: "a".repeat(40) } },
  "/repos/o/r/actions/runs?branch=night-integration&per_page=5": { workflow_runs: [
    { id: 900, workflow_id: 1, head_sha: "a".repeat(40), status: "completed", conclusion: "failure" },
  ] },
  "/repos/o/r/actions/runs/900/jobs?per_page=100": { jobs: [
    { id: 901, html_url: "https://github.com/o/r/runs/901", name: "build", conclusion: "failure" },
    { id: 902, name: "lint", conclusion: "success" },
  ] },
  "/repos/o/r/pulls?state=open&per_page=30": [
    { number: 12, title: "Add pets page", head: { ref: "feature/pets", sha: "b".repeat(40) }, base: { ref: "main" } },
    { number: 13, title: "NightCrawler fix", head: { ref: "nightcrawler/0123456789ab", sha: "c".repeat(40) }, base: { ref: "night-integration" } },
  ],
};
const sonar = { get: async () => ({ issues: [
  { key: "AX1", rule: "java:S1192", component: "o_r:src/main/java/Owner.java", message: "dup string", type: "CODE_SMELL" },
  { key: "AX2", rule: "java:S2699", component: "o_r:src/test/java/OwnerTests.java", message: "no assert", type: "CODE_SMELL" },
] }) };

function queue() {
  return new CaseQueue({ workspaces: config.workspaces, queue: createWorkQueue({ tenantWeights: { "team-a": 1, "team-b": 1 } }) });
}

describe("GitHub and SonarQube polling", () => {
  it("turns red checks on night-integration, open PRs and safe Sonar issues into candidates", async () => {
    const cands = await pollRepo({ workspaceId: "team-a", repo: repoA, github: github(routes), sonar });
    expect(cands.map((c) => [c.kind, c.title, c.priority])).toEqual([
      ["unknown", "CI red on night-integration: build", "high"],
      ["pr_review", "Review PR #12: Add pets page", "high"],
      ["sonar_issue", "Sonar java:S1192 in src/main/java/Owner.java: dup string", "low"],
    ]);
    expect(cands[1]?.target).toEqual({ ref: "feature/pets", sha: "b".repeat(40), prNumber: 12 });
    expect(cands[0]?.target).toEqual({ ref: "night-integration", sha: "a".repeat(40), ciRunId: 901, ciRunUrl: "https://github.com/o/r/runs/901" });
  });

  it("finds nothing on a repo with no night-integration branch, no PRs and no Sonar project", async () => {
    expect(await pollRepo({ workspaceId: "team-b", repo: repoB, github: github({ "/repos/o/r/pulls?state=open&per_page=30": [] }) })).toEqual([]);
  });
});

describe("dedup by fingerprint", () => {
  it("the case id is the SPEC §7 fingerprint of the candidate", async () => {
    const [pr] = (await pollRepo({ workspaceId: "team-a", repo: repoA, github: github(routes), sonar })).filter((c) => c.kind === "pr_review");
    const payload = candidatePayload(pr!, NOW);
    expect(payload.caseId).toBe(caseId("team-a", "pet", "pr_review", signatureFor("pr_review", { prNumber: 12, headSha: "b".repeat(40) })));
    expect(payload).toMatchObject({ night: "2026-12-19", signature: { prNumber: 12, headSha: "b".repeat(40) }, target: { prNumber: 12 } });
  });

  it("the same failure, seen by the schedule and the poller, makes one case", async () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-src-")));
    const q = queue();
    const log = new NightLog(paths, "team-a");
    const first = await pollRepo({ workspaceId: "team-a", repo: repoA, github: github(routes), sonar });
    const again = await pollRepo({ workspaceId: "team-a", repo: repoA, github: github(routes), sonar });
    expect(enqueueCandidates(q, log, first, NOW)).toEqual({ enqueued: 3, deduped: 0, deferred: 0 });
    expect(enqueueCandidates(q, log, again, new Date("2026-12-19T23:00:00Z"))).toEqual({ enqueued: 0, deduped: 3, deferred: 0 });
    expect(q.list()).toHaveLength(3);
    expect(readLog(paths, "team-a").filter((l) => l.event === "case.deduped")).toHaveLength(3);
  });

  it("the same failure in another workspace is that workspace's own case", async () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-src-")));
    const q = queue();
    const a = await pollRepo({ workspaceId: "team-a", repo: repoA, github: github(routes) });
    const b = await pollRepo({ workspaceId: "team-b", repo: repoB, github: github(routes) });
    enqueueCandidates(q, new NightLog(paths, "team-a"), a, NOW);
    expect(enqueueCandidates(q, new NightLog(paths, "team-b"), b, NOW).enqueued).toBe(2);
  });

  it("never re-opens a case parked in Needs you, but opens a new case when CI is red on a newer commit", () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-src-")));
    const q = queue();
    const log = new NightLog(paths, "team-a");
    const red = (sha: string): CaseCandidate => ({
      workspaceId: "team-a", repo: "pet", kind: "unknown", title: "CI red on night-integration: build", priority: "high",
      signature: { summary: `ci:night-integration:${sha}:build` }, target: { ref: "night-integration", sha },
    });
    enqueueCandidates(q, log, [red("a".repeat(40))], NOW);
    const lease = q.leaseNext("w1");
    q.fail(lease?.leaseId ?? "", "Ran out of attempts (3 of 3). Last error: boom", false);
    expect(enqueueCandidates(q, log, [red("a".repeat(40))], NOW)).toEqual({ enqueued: 0, deduped: 1, deferred: 0 });
    expect(enqueueCandidates(q, log, [red("a".repeat(40))], NOW)).toEqual({ enqueued: 0, deduped: 1, deferred: 0 });
    expect(q.list("queued")).toHaveLength(0);
    const parked = readLog(paths, "team-a").filter((l) => l.event === "case.parked");
    expect(parked.map((l) => l.detail)).toEqual(["CI red on night-integration: build: parked, waiting for you; only restart-from runs it again"]);
    expect(readLog(paths, "team-a").filter((l) => l.event === "case.enqueued")).toHaveLength(1);
    expect(enqueueCandidates(q, log, [red("b".repeat(40))], NOW)).toEqual({ enqueued: 1, deduped: 0, deferred: 0 });
    expect(q.list("queued").map((i) => (i.payload as { target?: { sha?: string } }).target?.sha)).toEqual(["b".repeat(40)]);
  });

  it("sees a case another process parked: the scheduler's queue never re-enqueues it on the same commit", () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-src-")));
    mkdirSync(paths.state, { recursive: true });
    const workspaces = [{ id: "team-a", weight: 1, maxConcurrentCases: 2 }];
    const scheduler = new CaseQueue({ workspaces, databasePath: paths.queue });
    const worker = new CaseQueue({ workspaces, databasePath: paths.queue });
    const log = new NightLog(paths, "team-a");
    const red: CaseCandidate = {
      workspaceId: "team-a", repo: "pet", kind: "unknown", title: "CI red on night-integration: build", priority: "high",
      signature: { summary: `ci:night-integration:${"a".repeat(40)}:build` }, target: { ref: "night-integration", sha: "a".repeat(40) },
    };
    try {
      enqueueCandidates(scheduler, log, [red], NOW);
      const lease = worker.leaseNext("w1");
      worker.fail(lease?.leaseId ?? "", "Ran out of attempts (3 of 3). Last error: boom", false);
      expect(enqueueCandidates(scheduler, log, [red], NOW)).toEqual({ enqueued: 0, deduped: 1, deferred: 0 });
      expect(readLog(paths, "team-a").filter((l) => l.event === "case.enqueued")).toHaveLength(1);
    } finally {
      scheduler.close();
      worker.close();
    }
  });

  it("caps a workspace at 50 new cases a night and counts the rest", () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-src-")));
    const many: CaseCandidate[] = Array.from({ length: 52 }, (_, i) => ({
      workspaceId: "team-a", repo: "pet", kind: "sonar_issue", title: `issue ${i}`, signature: { issueKey: `K${i}` },
      target: { ref: "main" }, priority: "low",
    }));
    expect(enqueueCandidates(queue(), new NightLog(paths, "team-a"), many, NOW)).toEqual({ enqueued: 50, deduped: 0, deferred: 2 });
  });
});
