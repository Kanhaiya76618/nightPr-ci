import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { postFindingsStep } from "../src/courier/actions.js";
import { checkProofChangeSet } from "../src/guard/rules.js";
import { findingId, findingMarker, type Finding, type Lead } from "../src/hunt/finding.js";
import { rankLeads } from "../src/hunt/leads.js";
import { proofTask, proveLead, type ProofPorts } from "../src/hunt/prove.js";
import { findingCandidate, runRepoHunt } from "../src/hunt/repo-hunt.js";
import { ReviewEventSchema, buildReview, type ReviewEvent } from "../src/hunt/review.js";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { candidatePayload } from "../src/schedule/sources.js";
import type { ChangeSet, TestRun } from "../src/schemas/case.js";
import { findingFingerprint } from "../src/store/fingerprint.js";
import { LiveGithub } from "../src/tools/github-live.js";
import { ReviewInputSchema } from "../src/tools/github-port.js";
import { FakeGithub } from "./fake-github.js";
import { readLog } from "./helpers.js";

const POLICY = { maxDiffLines: 200, forbiddenPaths: [], testPaths: ["src/test/**"] };
const SHA = "5e1d0c93b7a2f4e6d8c0b1a3f5e7d9c2b4a6f8e0";
const TOKEN = "github_pat_HUNTTOKEN0123456789abcdefghij";

const lead = (over: Partial<Lead> = {}): Lead => ({
  source: "sonar_issue", rule: "java:S2259", file: "src/main/java/OwnerController.java", line: 42,
  snippet: "owner.getPets().size()", claim: "owner.getPets() can be null when the owner has no pets",
  predicted: "NullPointerException", lessonPrs: [], ...over,
});

describe("finding fingerprints", () => {
  it("are stable across line shifts, whitespace and literal values", () => {
    const a = findingId(lead({ line: 42, snippet: "if (count > 10) { log(\"too many\"); }" }));
    const b = findingId(lead({ line: 97, snippet: "if (count >  12)\n{ log(\"way too many\"); }" }));
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{40}$/);
    expect(findingId(lead({ file: "src/main/java/VetController.java" }))).not.toBe(findingId(lead()));
    expect(findingId(lead({ rule: "java:S1192" }))).not.toBe(findingId(lead()));
    expect(findingFingerprint("S2259", "src/A.java:12", "a = b")).toBe(findingFingerprint("S2259", "src/A.java", "a = b"));
  });

  it("make the same confirmed bug the same repo_bug case on every night", () => {
    const f: Finding = { id: findingId(lead()), lead: lead(), status: "confirmed", reason: "failed as predicted", failingOutput: "x" };
    const night1 = candidatePayload(findingCandidate("team-a", "pet", f), new Date("2026-12-19T18:00:00Z"));
    const night2 = candidatePayload(findingCandidate("team-a", "pet", f), new Date("2026-12-20T18:00:00Z"));
    expect(night1.kind).toBe("repo_bug");
    expect(night1.caseId).toBe(night2.caseId);
  });

  it("use one hidden marker per finding", () => {
    expect(findingMarker("ab12")).toBe("<!-- nightcrawler:finding:ab12 -->");
  });
});

describe("leads", () => {
  it("ranks Sonar bugs and hotspots, bug-pattern lessons and Historian hotspots; skips tests; dedupes; caps", () => {
    const leads = rankLeads({
      projectKey: "o_r",
      sonarIssues: [
        { key: "A1", rule: "java:S1192", component: "o_r:src/main/java/A.java", message: "dup string", type: "CODE_SMELL", line: 3 },
        { key: "A2", rule: "java:S2259", component: "o_r:src/main/java/Owner.java", message: "NPE on pets", type: "BUG", line: 9 },
        { key: "A3", rule: "java:S2259", component: "o_r:src/test/java/OwnerTests.java", message: "NPE", type: "BUG", line: 1 },
      ],
      sonarHotspots: [{ key: "H1", ruleKey: "java:S2077", component: "o_r:src/main/java/Repo.java", message: "SQL built from input", line: 20 }],
      lessons: [
        { kind: "bug_pattern", text: "PR #41 added a null check on getPets()", files: ["src/main/java/Vet.java"], sourcePrs: [41], confidence: 0.8, status: "proposed" },
        { kind: "hotspot", text: "Owner.java is touched by most bug fixes", files: ["src/main/java/Owner.java"], sourcePrs: [12, 30], confidence: 0.6, status: "proposed" },
      ],
      max: 3,
    });
    expect(leads.map((l) => [l.source, l.file])).toEqual([
      ["sonar_issue", "src/main/java/Owner.java"],
      ["sonar_hotspot", "src/main/java/Repo.java"],
      ["bug_pattern", "src/main/java/Vet.java"],
    ]);
    expect(leads[2]?.lessonPrs).toEqual([41]);
  });
});

describe("the proof-test guard", () => {
  const cs = (files: ChangeSet["files"]): ChangeSet => ({ baseSha: SHA, headSha: SHA, files });

  it("allows exactly one new test file", () => {
    expect(checkProofChangeSet(cs([{ path: "src/test/java/OwnerNpeProofTests.java", added: 20, removed: 0, status: "A" }]), POLICY)).toEqual([]);
  });

  it("refuses any change to a non-test file, an edit to an existing test, and no test at all", () => {
    const main = checkProofChangeSet(cs([
      { path: "src/test/java/OwnerNpeProofTests.java", added: 20, removed: 0, status: "A" },
      { path: "src/main/java/OwnerController.java", added: 1, removed: 1, status: "M" },
    ]), POLICY);
    expect(main.map((v) => v.rule)).toEqual(["proof_non_test"]);
    expect(checkProofChangeSet(cs([{ path: "src/test/java/OwnerTests.java", added: 3, removed: 0, status: "M" }]), POLICY).map((v) => v.rule))
      .toContain("existing_test_edit");
    expect(checkProofChangeSet(cs([]), POLICY).map((v) => v.rule)).toEqual(["proof_no_test"]);
    expect(checkProofChangeSet(cs([{ path: "pom.xml", added: 1, removed: 0, status: "M" }]), POLICY).map((v) => v.rule)).toContain("proof_non_test");
  });
});

function ports(over: { files?: ChangeSet["files"]; run?: TestRun; output?: string; exit?: "success" | "failure" } = {}): ProofPorts & { tasks: string[]; resets: number } {
  const p = {
    tasks: [] as string[],
    resets: 0,
    writeProofTest: async (task: string) => {
      p.tasks.push(task);
      return { final_text: "", outcome: { status: "completed" }, exit_classification: over.exit ?? "success", session_id: "s" } as const;
    },
    readChangeSet: async (): Promise<ChangeSet> => ({ baseSha: SHA, headSha: SHA, files: over.files ?? [{ path: "src/test/java/OwnerNpeProofTests.java", added: 12, removed: 0, status: "A" }] }),
    runTests: async () => ({
      run: over.run ?? { exitCode: 1, failingTests: ["OwnerNpeProofTests.petsOfNewOwner"], durationMs: 5, timedOut: false },
      output: over.output ?? "[ERROR] OwnerNpeProofTests.petsOfNewOwner java.lang.NullPointerException",
    }),
    reset: async () => {
      p.resets++;
    },
  };
  return p;
}

describe("proving a lead (proof-first)", () => {
  it("asks Tirion for one new failing test and nothing else", () => {
    const task = proofTask(lead());
    expect(task).toContain("Write one new test file that fails if and only if this bug exists. Change nothing else.");
    expect(task).toContain("> owner.getPets().size()");
  });

  it("confirms a lead whose new test fails for the predicted reason, and resets the worktree", async () => {
    const p = ports();
    const f = await proveLead(lead(), p, POLICY);
    expect(f).toMatchObject({ status: "confirmed", proofTest: "src/test/java/OwnerNpeProofTests.java" });
    expect(p.resets).toBe(1);
  });

  it("leaves a lead suspected when the test passes, fails for another reason, the guard refuses or Tirion fails", async () => {
    expect((await proveLead(lead(), ports({ run: { exitCode: 0, failingTests: [], durationMs: 1, timedOut: false }, output: "BUILD SUCCESS" }), POLICY)).status).toBe("suspected");
    expect((await proveLead(lead(), ports({ output: "[ERROR] OwnerNpeProofTests.petsOfNewOwner expected 1 but was 2" }), POLICY)).reason).toMatch(/not for the predicted reason/);
    expect((await proveLead(lead(), ports({ run: { exitCode: 1, failingTests: ["OtherTests.x"], durationMs: 1, timedOut: false } }), POLICY)).status).toBe("suspected");
    const refused = await proveLead(lead(), ports({ files: [{ path: "src/main/java/OwnerController.java", added: 1, removed: 0, status: "M" }] }), POLICY);
    expect(refused).toMatchObject({ status: "suspected", reason: expect.stringContaining("guard refused") });
    expect((await proveLead(lead(), ports({ exit: "failure" }), POLICY)).reason).toContain("Tirion ended with failure");
  });
});

describe("repo bug hunt", () => {
  it("proves each lead once (journaled), enqueues confirmed bugs as repo_bug cases and logs suspected ones", async () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-hunt-")));
    const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
    const leads = [lead(), lead({ file: "src/main/java/Vet.java", snippet: "vet.getSpecialties()" })];
    let proved = 0;
    const prove = async (l: Lead): Promise<Finding> => {
      proved++;
      return { id: findingId(l), lead: l, status: l.file.includes("Vet") ? "suspected" : "confirmed", reason: "r", failingOutput: "" };
    };
    const input = { journal, log: new NightLog(paths, "team-a"), workspaceId: "team-a", repo: "pet", leads, prove };
    const first = await runRepoHunt(input);
    const again = await runRepoHunt(input);
    journal.close();
    expect(first.confirmed.map((f) => f.lead.file)).toEqual(["src/main/java/OwnerController.java"]);
    expect(first.candidates.map((c) => c.kind)).toEqual(["repo_bug"]);
    expect(again.confirmed).toHaveLength(1);
    expect(proved).toBe(2);
    expect(readLog(paths, "team-a").filter((l) => l.event === "hunt.suspected")).toHaveLength(1);
  });
});

describe("PR reviews are COMMENT only", () => {
  it("has no other event, in types and at run time", () => {
    const ok: ReviewEvent = "COMMENT";
    // @ts-expect-error APPROVE is not a review event that exists in this code
    const approve: ReviewEvent = "APPROVE";
    expect(ReviewEventSchema.safeParse(ok).success).toBe(true);
    for (const event of [approve, "REQUEST_CHANGES", "comment", ""]) {
      expect(ReviewEventSchema.safeParse(event).success).toBe(false);
      expect(ReviewInputSchema.safeParse({ prNumber: 1, headSha: SHA, event, body: "b", comments: [] }).success).toBe(false);
    }
  });

  const confirmed = (l: Lead): Finding => ({ id: findingId(l), lead: l, status: "confirmed", reason: "failed as predicted", failingOutput: "java.lang.NullPointerException at Owner.java:42", proofTest: "src/test/java/P.java" });

  it("builds one review: line comments for confirmed findings, suspected ones collapsed, a marker per finding", () => {
    const sus: Finding = { id: findingId(lead({ file: "src/main/java/Vet.java" })), lead: lead({ file: "src/main/java/Vet.java" }), status: "suspected", reason: "test passed", failingOutput: "" };
    const review = buildReview({ caseId: "0123456789ab", prNumber: 7, headSha: SHA, findings: [confirmed(lead()), sus], existingMarkers: [] });
    expect(review?.event).toBe("COMMENT");
    expect(review?.comments).toHaveLength(1);
    expect(review?.comments[0]).toMatchObject({ path: "src/main/java/OwnerController.java", line: 42, side: "RIGHT" });
    expect(review?.comments[0]?.body).toContain(findingMarker(findingId(lead())));
    expect(review?.comments[0]?.body).toContain("java:S2259");
    expect(review?.body).toContain("<details>");
    expect(review?.body).toContain(findingMarker(sus.id));
  });

  it("a new push posts no finding that is already on the PR", async () => {
    const fake = new FakeGithub();
    fake.refs.set("feature/x", SHA);
    fake.pulls.push({ number: 7, node_id: "PR_7", head: { ref: "feature/x", sha: SHA }, base: { ref: "main" }, draft: false, merged: false });
    const gh = new LiveGithub({ repo: "o/r", token: TOKEN, fetchImpl: fake.fetch, sleep: async () => undefined });
    const f = confirmed(lead());
    await postFindingsStep({ github: gh, caseId: "0123456789ab" }, 7, SHA, [f]).run({ idempotencyKey: "k", prior: {} });
    const newHead = "a".repeat(40);
    const second = await postFindingsStep({ github: gh, caseId: "ba9876543210" }, 7, newHead, [f]).run({ idempotencyKey: "k2", prior: {} });
    expect(second).toMatchObject({ idempotentSkip: true, posted: 0 });
    expect(fake.writes().filter((w) => w.path.endsWith("/reviews"))).toHaveLength(1);
    expect(fake.writes().every((w) => (w.body as { event?: string }).event === "COMMENT")).toBe(true);
  });
});
