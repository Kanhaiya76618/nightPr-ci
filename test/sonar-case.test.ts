import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { livePorts, type LivePortsInput } from "../src/live/ports.js";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { caseFromFixture, fixtureDir, loadFixture, type ReplayFixture } from "../src/replay/fixture.js";
import { replayPorts } from "../src/replay/ports.js";
import type { TestRun } from "../src/schemas/case.js";
import type { CasePorts } from "../src/stages/context.js";
import { ReplayGithub, readEffects } from "../src/tools/replay-github.js";
import { runSonarCheck, type SonarIssue } from "../src/verify/sonar-check.js";
import { readSonarIssue, type SonarIssueRef } from "../src/verify/sonar-issue.js";
import { runCase } from "../src/workflow/run-case.js";
import { readLog } from "./helpers.js";

const WS = "petclinic-team";
const REPO = "petclinic-night";
const FILE = "src/main/java/org/springframework/samples/petclinic/owner/Owner.java";
const issue: SonarIssueRef = { key: "AX1", rule: "java:S1192", file: FILE, line: 42, message: "Define a constant", type: "CODE_SMELL" };
const journals: SqliteOmegaDurableTaskJournalStore[] = [];
afterEach(() => {
  journals.splice(0).forEach((j) => j.close());
});

const PASSED: TestRun = { exitCode: 0, failingTests: [], durationMs: 1, timedOut: false, ranTests: true };
const clean = { status: "passed" as const, newIssues: [], reason: "no new issues", issue: { status: "passed" as const, reason: "java:S1192 is gone" } };

async function run(over: Partial<CasePorts>) {
  const recorded = loadFixture(fixtureDir(WS, REPO));
  const { reproduce, verify } = recorded.case; // no bisect: there is no failing test to bisect
  const fixture: ReplayFixture = { ...recorded, case: { reproduce, verify, kind: "sonar_issue", title: "Sonar java:S1192 in Owner.java", signature: { issueKey: "AX1" } } };
  const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-sonar-case-")));
  const base = replayPorts(fixture);
  const runTests = vi.fn(async () => PASSED);
  const runFixer = vi.fn(base.runFixer);
  const sonarCheck = vi.fn(over.sonarCheck ?? (async () => clean));
  const ports: CasePorts = { ...base, runTests, sonarIssue: async () => ({ status: "open", issue }), ...over, runFixer, sonarCheck };
  const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
  journals.push(journal);
  const github = new ReplayGithub({ file: paths.replayGithub(WS), workspaceId: WS });
  const outcome = await runCase(caseFromFixture(WS, REPO, fixture, new Date()), { paths, journal, github, log: new NightLog(paths, WS), fixture, ports });
  const lines = readLog(paths, WS);
  const finished = (stage: string) => lines.findLast((l) => l.event === "stage.finished" && l.stage === stage)?.detail;
  const delivered = lines.find((l) => l.event === "narrate" && l.stage === "deliver")?.why;
  return { outcome, runTests, runFixer, sonarCheck, lines, finished, delivered, effects: readEffects(paths.replayGithub(WS)).map((e) => e.kind) };
}

describe("a case opened from a SonarQube issue", () => {
  it("skips the test reproduction, goes to Investigate and Change, and is merged when the issue is gone", async () => {
    const prefetch = vi.fn(async () => ({ status: "fetched" as const }));
    const r = await run({ prefetch });
    expect(r.outcome.status).toBe("succeeded");
    expect(r.runTests).not.toHaveBeenCalled();
    expect(prefetch).toHaveBeenCalledTimes(1);
    expect(r.finished("investigate")).toBe("done");
    const task = r.runFixer.mock.calls[0]?.[0] ?? "";
    expect(task).toContain("> rule: java:S1192");
    expect(task).toContain(`> file: ${FILE}:42`);
    expect(task).toContain("never add NOSONAR");
    expect(task).not.toContain("one new test that fails on the bug");
    expect(r.sonarCheck).toHaveBeenCalledWith(expect.anything(), issue);
    expect(r.effects).toContain("merge");
  });

  it("sends the issue back to Tirion once when it is still there, then parks without a push", async () => {
    const r = await run({ sonarCheck: async () => ({ ...clean, issue: { status: "failed", reason: "java:S1192 is still in Owner.java" } }) });
    expect(r.runFixer).toHaveBeenCalledTimes(2);
    expect(r.runFixer.mock.calls[1]?.[0]).toContain("java:S1192 is still in Owner.java");
    expect(r.finished("verify")).toBe("needs_person");
    expect(r.effects).toEqual([]);
  });

  it("never promotes when nothing could prove the issue is gone", async () => {
    for (const check of [{ status: "skipped" as const, newIssues: [], reason: "server down" }, { ...clean, issue: { status: "skipped" as const, reason: "not seen" } }]) {
      const r = await run({ sonarCheck: async () => check });
      expect(r.runFixer).toHaveBeenCalledTimes(1);
      expect(r.finished("verify")).toBe("needs_person");
      expect(r.effects).not.toContain("merge");
    }
  });

  it("still needs the tests to pass three times", async () => {
    const r = await run({ runVerifyTests: async (n) => (n === 3 ? { ...PASSED, exitCode: 1, failingTests: ["OwnerTests.a"] } : PASSED) });
    expect(r.finished("verify")).toBe("needs_person");
    expect(r.effects).toEqual([]);
  });

  it("keeps proof-first for what SonarQube calls a bug: no fix without a failing test", async () => {
    const r = await run({ sonarIssue: async () => ({ status: "open", issue: { ...issue, type: "BUG" } }) });
    expect(r.runFixer).not.toHaveBeenCalled();
    expect(r.delivered).toContain("needs a failing test first");
    expect(r.effects).toEqual([]);
  });

  it("does nothing for an issue that is already closed, and asks a person when SonarQube can't be read", async () => {
    const closed = await run({ sonarIssue: async () => ({ status: "closed", reason: "RESOLVED" }) });
    expect(closed.runFixer).not.toHaveBeenCalled();
    expect(closed.delivered).toContain("already closed");
    const unset = await run({ sonarIssue: undefined } as unknown as Partial<CasePorts>);
    expect(unset.finished("reproduce")).toBe("needs_person");
    expect(unset.runFixer).not.toHaveBeenCalled();
  });

  it("fetches artifacts the offline Verify run is missing, since Reproduce ran no test that would have", async () => {
    const missing: TestRun = { exitCode: 1, failingTests: [], durationMs: 1, timedOut: false, ranTests: false, reason: "offline", missingArtifacts: ["a.b:c:1.0"] };
    const fetched: string[][] = [];
    let calls = 0;
    const r = await run({
      runVerifyTests: async () => (++calls === 1 ? missing : PASSED),
      fetchArtifacts: async (c) => { fetched.push([...c]); return { fetched: [...c], alreadyPresent: [], failed: [] }; },
    });
    expect(fetched).toEqual([["a.b:c:1.0"]]);
    expect(r.runFixer).toHaveBeenCalledTimes(1);
    expect(r.effects).toContain("merge");
  });
});

describe("proving the issue is gone", () => {
  const found: SonarIssue = { rule: "java:S1192", message: "Define a constant", severity: "MINOR" };
  const files = [{ path: FILE, base: "before", fix: "after" }];
  const answers = (before: SonarIssue[], after: SonarIssue[]) => async (_f: string, c: string) => (c.startsWith("before") ? before : after);

  it("passes when the analyzer saw it before the fix and not after", async () => {
    expect(await runSonarCheck(files, answers([found], []), issue)).toMatchObject({ status: "passed", issue: { status: "passed" } });
    expect(await runSonarCheck(files, answers([found, found], [found]), issue)).toMatchObject({ issue: { status: "passed" } });
  });

  it("fails when it is still there, the file was not changed, or the rule was only silenced", async () => {
    expect((await runSonarCheck(files, answers([found], [found]), issue)).issue?.status).toBe("failed");
    expect((await runSonarCheck([{ path: "Other.java", base: "before", fix: "after" }], answers([], []), issue)).issue).toMatchObject({ status: "failed", reason: expect.stringContaining("does not change") });
    for (const fix of ["after // NOSONAR", "after @SuppressWarnings(\"java:S1192\")"]) {
      expect((await runSonarCheck([{ path: FILE, base: "before", fix }], answers([found], []), issue)).issue).toMatchObject({ status: "failed", reason: expect.stringContaining("silences") });
    }
  });

  it("is skipped, never passed, when the analyzer does not see the issue even before the fix", async () => {
    expect((await runSonarCheck(files, answers([], []), issue)).issue?.status).toBe("skipped");
  });

  it("allows no new issue at all, not even a minor one; other cases keep the major-or-worse rule", async () => {
    const minor: SonarIssue = { rule: "java:S100", message: "rename", severity: "MINOR" };
    expect((await runSonarCheck(files, answers([found], [minor]), issue)).status).toBe("failed");
    expect(await runSonarCheck(files, answers([], [minor]))).toMatchObject({ status: "passed" });
  });
});

describe("reading the issue from SonarQube Cloud", () => {
  const raw = { key: "AX1", rule: "java:S1192", component: `proj:${FILE}`, line: 42, message: "Define a constant", type: "CODE_SMELL", status: "OPEN" };
  const read = (issues: unknown[]) => readSonarIssue({ get: async () => ({ issues }) }, { projectKey: "proj", organization: "org", issueKey: "AX1" });

  it("is open only when SonarQube says so, for this project", async () => {
    expect(await read([raw])).toEqual({ status: "open", issue });
    expect(await read([{ ...raw, status: "RESOLVED" }])).toMatchObject({ status: "closed" });
    expect(await read([])).toMatchObject({ status: "closed" });
    expect(await read([{ ...raw, component: "other-team:Owner.java" }])).toMatchObject({ status: "closed" });
  });

  it("is wired into the live ports with the case's issue key, and compares base and fix", async () => {
    const asked: string[] = [];
    const worktree = mkdtempSync(path.join(tmpdir(), "nc-sonar-wt-"));
    writeFileSync(path.join(worktree, "pom.xml"), "<project/>");
    const fetchImpl = (async (url: string) => { asked.push(url); return Response.json({ issues: [raw] }); }) as unknown as typeof fetch;
    const input = { worktree, caseDir: worktree, fetchImpl, sonarIssueKey: "AX1", sonar: { token: "t", organization: "org", projectKey: "proj" } } as unknown as LivePortsInput;
    expect(await livePorts(input).sonarIssue?.()).toEqual({ status: "open", issue });
    expect(asked).toEqual(["https://sonarcloud.io/api/issues/search?issues=AX1&organization=org"]);
    expect(livePorts({ ...input, sonarIssueKey: undefined } as unknown as LivePortsInput).sonarIssue).toBeUndefined();
  });
});
