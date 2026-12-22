import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore, type OmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkChangeSet, checkProofKept, checkProofPath, type GuardPolicy } from "../src/guard/rules.js";
import { findingId, type Finding, type Lead } from "../src/hunt/finding.js";
import { writeProofFile } from "../src/hunt/proof-file.js";
import { proveLead, type ProofPorts } from "../src/hunt/prove.js";
import { findingCandidate } from "../src/hunt/repo-hunt.js";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { fixtureDir, loadFixture } from "../src/replay/fixture.js";
import { replayPorts } from "../src/replay/ports.js";
import { candidatePayload } from "../src/schedule/sources.js";
import { CasePayloadSchema, type CasePayload, type ChangeSet, type Proof, type TestRun } from "../src/schemas/case.js";
import type { CasePorts } from "../src/stages/context.js";
import { commitWorktree, readChangeSet } from "../src/tools/changeset.js";
import { ReplayGithub, duplicateEffects, readEffects, type ReplayEffect } from "../src/tools/replay-github.js";
import { buildFixTask } from "../src/tools/tirion.js";
import { runCase } from "../src/workflow/run-case.js";
import { readLog } from "./helpers.js";

const WS = "petclinic-team";
const REPO = "petclinic-night";
const POLICY: GuardPolicy = { maxDiffLines: 200, forbiddenPaths: [], testPaths: ["src/test/**"] };
const MAIN = "src/main/java/org/springframework/samples/petclinic/owner/Owner.java";
const PROOF = "src/test/java/org/springframework/samples/petclinic/owner/OwnerPetsProofTests.java";
const BUGGY = "class Owner {\n  java.util.List<Pet> getPets() {\n    return null;\n  }\n}\n";
const FIXED = "class Owner {\n  java.util.List<Pet> getPets() {\n    return java.util.List.of();\n  }\n}\n";
const PROOF_TEST = "class OwnerPetsProofTests {\n  @Test\n  void petsOfNewOwner() {\n    assertThat(new Owner().getPets()).isEmpty();\n  }\n}\n";
const PASSED: TestRun = { exitCode: 0, failingTests: [], durationMs: 1, timedOut: false, ranTests: true };

const lead: Lead = {
  source: "sonar_issue", rule: "java:S2259", file: MAIN, line: 3, snippet: "return null;",
  claim: "getPets() returns null for a new owner", predicted: "NullPointerException", lessonPrs: [],
};
const confirmed = (over: Partial<Finding> = {}): Finding => ({
  id: findingId(lead), lead, status: "confirmed", reason: "fails as predicted", failingOutput: "NullPointerException",
  proofTest: PROOF, proofContent: PROOF_TEST, ...over,
});
const proofOf = (over: Partial<Proof> = {}): Proof => ({
  findingId: findingId(lead), rule: lead.rule, claim: lead.claim, testPath: PROOF, content: PROOF_TEST, ...over,
});

const journals: OmegaDurableTaskJournalStore[] = [];
afterEach(() => {
  journals.splice(0).forEach((j) => (j as SqliteOmegaDurableTaskJournalStore).close());
});

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

/** A target checkout with the bug committed: the case worktree. */
function targetRepo(): { dir: string; base: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "nc-bug-wt-"));
  git(dir, "init", "-q");
  mkdirSync(path.join(dir, path.dirname(MAIN)), { recursive: true });
  writeFileSync(path.join(dir, MAIN), BUGGY);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return { dir, base: git(dir, "rev-parse", "HEAD") };
}

const inBase = (dir: string, base: string) => async (file: string): Promise<boolean> => {
  try {
    git(dir, "cat-file", "-e", `${base}:${file}`);
    return true;
  } catch {
    return false;
  }
};

/** The sandbox, scripted: the proof test fails while the bug is there; nothing fails without the proof. */
function suite(dir: string): TestRun {
  const proof = path.join(dir, PROOF);
  const buggy = readFileSync(path.join(dir, MAIN), "utf8").includes("return null");
  return existsSync(proof) && buggy
    ? { exitCode: 1, failingTests: ["OwnerPetsProofTests.petsOfNewOwner"], durationMs: 1, timedOut: false, ranTests: true, excerpt: "[ERROR] OwnerPetsProofTests.petsOfNewOwner:4 » NullPointer" }
    : PASSED;
}

describe("a repo_bug case payload carries its proof", () => {
  const night = new Date("2026-12-22T18:00:00Z");

  it("takes the proof test, rule, claim and finding id from a confirmed finding, outside the fingerprint", () => {
    const withProof = candidatePayload(findingCandidate(WS, REPO, confirmed()), night);
    const without = candidatePayload(findingCandidate(WS, REPO, confirmed({ proofContent: undefined } as Partial<Finding>)), night);
    expect(withProof.proof).toEqual(proofOf());
    expect(CasePayloadSchema.parse(withProof).proof).toEqual(proofOf());
    expect(without.proof).toBeUndefined();
    expect(withProof.caseId).toBe(without.caseId);
  });

  it("parses an older queued payload that has no proof, and refuses an oversized or malformed one", () => {
    const older = candidatePayload(findingCandidate(WS, REPO, confirmed()), night);
    const noProof = Object.fromEntries(Object.entries(older).filter(([key]) => key !== "proof"));
    expect(CasePayloadSchema.safeParse(noProof).success).toBe(true);
    expect(CasePayloadSchema.safeParse({ ...older, proof: { ...proofOf(), content: "x".repeat(200_000) } }).success).toBe(false);
    expect(CasePayloadSchema.safeParse({ ...older, proof: { ...proofOf(), findingId: "nope" } }).success).toBe(false);
    expect(CasePayloadSchema.safeParse({ ...older, proof: { ...proofOf(), extra: 1 } }).success).toBe(false);
  });

  it("drops a proof too big for the queue rather than queueing it cut", () => {
    const big = candidatePayload(findingCandidate(WS, REPO, confirmed({ proofContent: "x".repeat(200_000) })), night);
    expect(big.proof).toBeUndefined();
  });
});

describe("the proof test path", () => {
  it("must be a plain new path under a test folder", () => {
    expect(checkProofPath(PROOF, POLICY)).toBeUndefined();
    for (const bad of ["src/main/java/Owner.java", "src/test/../main/java/X.java", "/src/test/java/X.java", "src/test\\java\\X.java", "src/test//X.java", "pom.xml", "src/test/resources/application.properties"]) {
      expect(checkProofPath(bad, POLICY)?.rule).toBe("proof_path");
    }
  });
});

describe("writing the proof test into the case worktree (check-before-act)", () => {
  it("writes it once; a second write finds it already there", async () => {
    const { dir, base } = targetRepo();
    expect(await writeProofFile(dir, proofOf(), POLICY, inBase(dir, base))).toEqual({ status: "written", path: PROOF });
    expect(readFileSync(path.join(dir, PROOF), "utf8")).toBe(PROOF_TEST);
    expect(await writeProofFile(dir, proofOf(), POLICY, inBase(dir, base))).toEqual({ status: "already_there", path: PROOF });
  });

  it("never overwrites an existing file, never follows a symlink, never leaves the test folder", async () => {
    const { dir, base } = targetRepo();
    mkdirSync(path.join(dir, path.dirname(PROOF)), { recursive: true });
    writeFileSync(path.join(dir, PROOF), "someone else's test\n");
    expect(await writeProofFile(dir, proofOf(), POLICY, inBase(dir, base))).toMatchObject({ status: "refused" });
    expect(readFileSync(path.join(dir, PROOF), "utf8")).toBe("someone else's test\n");

    const outside = mkdtempSync(path.join(tmpdir(), "nc-outside-"));
    const linked = targetRepo();
    mkdirSync(path.join(linked.dir, "src"), { recursive: true });
    symlinkSync(outside, path.join(linked.dir, "src", "test"));
    expect(await writeProofFile(linked.dir, proofOf(), POLICY, inBase(linked.dir, linked.base))).toMatchObject({ status: "refused", reason: expect.stringContaining("symbolic link") });
    expect(existsSync(path.join(outside, "java"))).toBe(false);

    expect(await writeProofFile(dir, proofOf({ testPath: "src/test/../main/X.java" }), POLICY, inBase(dir, base))).toMatchObject({ status: "refused" });
  });

  it("refuses a path the base commit already has, even with the same content", async () => {
    const { dir } = targetRepo();
    mkdirSync(path.join(dir, path.dirname(PROOF)), { recursive: true });
    writeFileSync(path.join(dir, PROOF), PROOF_TEST);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "tests");
    const base = git(dir, "rev-parse", "HEAD");
    expect(await writeProofFile(dir, proofOf(), POLICY, inBase(dir, base))).toMatchObject({ status: "refused", reason: expect.stringContaining("already in the repository") });
  });
});

describe("guard rule: the Fixer keeps the proof test", () => {
  const cs = (files: ChangeSet["files"]): ChangeSet => ({ baseSha: "a".repeat(40), headSha: "b".repeat(40), files });
  const lines = PROOF_TEST.split("\n").slice(0, -1);
  const fix = { path: MAIN, added: 1, removed: 1, status: "M" as const, addedLines: ["    return java.util.List.of();"] };

  it("passes when the proof test is in the change exactly as proved", () => {
    expect(checkProofKept(cs([fix, { path: PROOF, added: lines.length, removed: 0, status: "A", addedLines: lines }]), proofOf())).toBeUndefined();
  });

  it("refuses a change that deletes, leaves out or edits the proof test", () => {
    expect(checkProofKept(cs([fix]), proofOf())?.rule).toBe("proof_test_changed");
    expect(checkProofKept(cs([fix, { path: PROOF, added: 0, removed: lines.length, status: "D", addedLines: [] }]), proofOf())?.rule).toBe("proof_test_changed");
    const edited = [...lines.slice(0, 3), "    // weakened", ...lines.slice(4)];
    expect(checkProofKept(cs([fix, { path: PROOF, added: edited.length, removed: 0, status: "A", addedLines: edited }]), proofOf())?.rule).toBe("proof_test_changed");
  });

  it("is a rule of its own: the general diff check alone would allow a new test file", () => {
    expect(checkChangeSet(cs([fix]), "nightcrawler/abc", POLICY)).toEqual([]);
  });
});

describe("the fix task of a repo_bug", () => {
  it("names the regression test and forbids touching it", () => {
    const task = buildFixTask({ title: "t", kind: "repo_bug", why: "w", evidence: [], failingOutput: "f", regressionTest: PROOF });
    expect(task).toContain(`makes the regression test ${PROOF} pass`);
    expect(task).toContain("never edit, move or delete it");
    expect(task).not.toContain("plus one new test that fails on the bug");
  });
});

interface Run {
  readonly paths: Paths;
  readonly dir: string;
  readonly base: string;
  readonly payload: CasePayload;
}

function setup(finding: Finding = confirmed()): Run {
  const { dir, base } = targetRepo();
  const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-bug-case-")));
  const payload = candidatePayload(findingCandidate(WS, REPO, finding), new Date());
  return { paths, dir, base, payload };
}

function casePorts(r: Run, over: Partial<CasePorts> = {}) {
  const fixture = loadFixture(fixtureDir(WS, REPO));
  const runFixer = vi.fn(async (_task: string) => {
    writeFileSync(path.join(r.dir, MAIN), FIXED);
    return { final_text: "", outcome: { status: "completed" }, exit_classification: "success", session_id: "s" } as const;
  });
  const ports: CasePorts = {
    ...replayPorts(fixture),
    runTests: async () => suite(r.dir),
    runVerifyTests: async () => suite(r.dir),
    writeProof: (proof) => writeProofFile(r.dir, proof, POLICY, inBase(r.dir, r.base)),
    runFixer,
    readChangeSet: async () => {
      await commitWorktree(r.dir, "fix: getPets() never returns null");
      return readChangeSet(r.dir, r.base);
    },
    sonarCheck: async () => ({ status: "passed", newIssues: [], reason: "no new issues" }),
    cloudGate: async () => ({ status: "passed", reason: "gate passed", failedConditions: [] }),
    ...over,
  };
  return { fixture, ports, runFixer };
}

async function runIt(r: Run, ports: CasePorts, github: ReplayGithub, payload: CasePayload = r.payload) {
  const journal = await SqliteOmegaDurableTaskJournalStore.open(r.paths.journal);
  journals.push(journal);
  return runCase(payload, {
    paths: r.paths, journal, github, log: new NightLog(r.paths, WS), fixture: loadFixture(fixtureDir(WS, REPO)), ports, policy: POLICY,
  });
}

const gh = (r: Run, options: { onEffect?: (e: ReplayEffect) => void } = {}) => new ReplayGithub({ file: r.paths.replayGithub(WS), workspaceId: WS, ...options });
const lines = (r: Run) => readLog(r.paths, WS);
const finished = (r: Run, stage: string) => lines(r).findLast((l) => l.event === "stage.finished" && l.stage === stage)?.detail;
const delivered = (r: Run) => lines(r).findLast((l) => l.event === "narrate" && l.stage === "deliver")?.why ?? "";
const committed = (r: Run, sha: string) => git(r.dir, "diff", "--name-status", `${r.base}..${sha}`);

/** The proof as Tirion first writes it: tabs, which spring-javaformat:validate refuses before any test runs. */
const UNFORMATTED = PROOF_TEST.replaceAll("  ", "\t");
const FORMAT_FAILURE = [
  "[INFO] --- spring-javaformat:0.0.43:validate (default) @ spring-petclinic ---",
  "[ERROR] Failed to execute goal io.spring.javaformat:spring-javaformat-maven-plugin:0.0.43:validate (default) on project spring-petclinic: Formatting violations found in the following files:",
  `[ERROR]  * ${PROOF}`,
].join("\n");

/** The sandbox with the target's formatter check: it runs before the tests and stops the build on a tab. */
function suiteWithOutput(dir: string): { run: TestRun; output: string } {
  const proof = path.join(dir, PROOF);
  if (existsSync(proof) && readFileSync(proof, "utf8").includes("\t")) {
    return { run: { exitCode: 1, failingTests: [], durationMs: 1, timedOut: false, ranTests: false, reason: FORMAT_FAILURE }, output: FORMAT_FAILURE };
  }
  const run = suite(dir);
  return { run, output: run.exitCode === 0 ? "Tests run: 1, Failures: 0" : "[ERROR] OwnerPetsProofTests.petsOfNewOwner:4 java.lang.NullPointerException\nTests run: 1, Failures: 1" };
}

describe("hunt to draft PR, end to end", () => {
  it("proves a bug after one formatting repair, queues it with its proof, fixes it and opens a draft PR with the proof test", async () => {
    const { dir, base } = targetRepo();
    const tasks: string[] = [];
    const proofPorts: ProofPorts = {
      writeProofTest: async (task) => {
        tasks.push(task);
        mkdirSync(path.join(dir, path.dirname(PROOF)), { recursive: true });
        writeFileSync(path.join(dir, PROOF), tasks.length === 1 ? UNFORMATTED : PROOF_TEST);
        return { final_text: "", outcome: { status: "completed" }, exit_classification: "success", session_id: `s${tasks.length}` };
      },
      readChangeSet: async () => {
        await commitWorktree(dir, "test: NightCrawler proof");
        return readChangeSet(dir, base);
      },
      runTests: async () => suiteWithOutput(dir),
      readFile: async (file) => readFileSync(path.join(dir, file), "utf8"),
      reset: async () => {
        git(dir, "reset", "-q", "--hard", base);
        git(dir, "clean", "-fdq");
      },
    };
    const finding = await proveLead(lead, proofPorts, POLICY);
    expect(finding).toMatchObject({ status: "confirmed", proofTest: PROOF, proofContent: PROOF_TEST });
    expect(tasks).toHaveLength(2);
    expect(tasks[1]).toContain("> [ERROR] Failed to execute goal io.spring.javaformat");
    expect(existsSync(path.join(dir, PROOF))).toBe(false);

    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-hunt-e2e-")));
    const r: Run = { paths, dir, base, payload: candidatePayload(findingCandidate(WS, REPO, finding), new Date()) };
    expect(r.payload.proof).toMatchObject({ testPath: PROOF, content: PROOF_TEST, rule: lead.rule, findingId: finding.id });
    const { ports, runFixer } = casePorts(r);
    expect((await runIt(r, ports, gh(r))).status).toBe("succeeded");
    expect(runFixer).toHaveBeenCalledTimes(1);
    expect(runFixer.mock.calls[0]?.[0]).toContain("Follow the project's formatter and style checks");
    const effects = readEffects(r.paths.replayGithub(WS));
    expect(duplicateEffects(effects)).toEqual([]);
    const pr = effects.filter((e) => e.kind === "pr");
    expect(pr).toHaveLength(1);
    expect(pr[0]?.body).toContain("### Regression test");
    const sha = effects.find((e) => e.kind === "push")?.key.split("@")[1] ?? "";
    expect(committed(r, sha)).toContain(`A\t${PROOF}`);
    expect(committed(r, sha)).toContain(`M\t${MAIN}`);
  });
});

describe("guard rule: never turn a target check off", () => {
  it("refuses a fix whose added lines switch off a formatter, linter or analyzer", () => {
    for (const line of ["// @formatter:off", "/* eslint-disable */", "// CHECKSTYLE:OFF", "int x; // NOSONAR", "// spotless:off", "// prettier-ignore"]) {
      const cs = { files: [{ path: MAIN, added: 1, removed: 0, status: "M" as const, addedLines: [line] }] };
      expect(checkChangeSet(cs, "nightcrawler/abc", POLICY).map((v) => v.rule)).toContain("check_disabled");
    }
    expect(checkChangeSet({ files: [{ path: MAIN, added: 1, removed: 0, status: "M", addedLines: ["return java.util.List.of();"] }] }, "nightcrawler/abc", POLICY)).toEqual([]);
  });
});

describe("a repo_bug case end to end", () => {
  it("writes the proof test before the tests run, reproduces with it, fixes, and opens a draft PR with it as the regression test", async () => {
    const r = setup();
    const { ports, runFixer } = casePorts(r);
    expect((await runIt(r, ports, gh(r))).status).toBe("succeeded");
    expect(finished(r, "reproduce")).toBe("done");
    expect(runFixer).toHaveBeenCalledTimes(1);
    expect(runFixer.mock.calls[0]?.[0]).toContain(`regression test ${PROOF}`);
    const effects = readEffects(r.paths.replayGithub(WS));
    const pr = effects.find((e) => e.kind === "pr");
    expect(pr?.body).toContain("Regression test");
    expect(pr?.body).toContain(PROOF);
    const push = effects.find((e) => e.kind === "push");
    const sha = push?.key.split("@")[1] ?? "";
    expect(committed(r, sha)).toContain(`A\t${PROOF}`);
    expect(git(r.dir, "show", `${sha}:${PROOF}`)).toBe(PROOF_TEST.trimEnd());
    expect(duplicateEffects(effects)).toEqual([]);
    const write = lines(r).find((l) => l.event === "step.finished" && l.step === "write-proof");
    const firstRun = lines(r).findIndex((l) => l.event === "step.started" && l.stage === "reproduce" && l.step === "test-run-1");
    expect(lines(r).indexOf(write as never)).toBeLessThan(firstRun);
  });

  it("says could not reproduce only when the proof test itself passes", async () => {
    const r = setup();
    const { ports, runFixer } = casePorts(r, { runTests: async () => PASSED });
    await runIt(r, ports, gh(r));
    expect(runFixer).not.toHaveBeenCalled();
    expect(lines(r).find((l) => l.event === "stage.finished" && l.stage === "reproduce")).toBeDefined();
    expect(lines(r).findLast((l) => l.event === "narrate" && l.stage === "reproduce")?.why).toContain(`the proof test ${PROOF} passed`);
    expect(delivered(r)).toMatch(/^could not reproduce/);
  });

  it("goes to a person when the runs fail somewhere else but the proof test passes", async () => {
    const r = setup();
    const other: TestRun = { exitCode: 1, failingTests: ["VetTests.x"], durationMs: 1, timedOut: false, ranTests: true };
    const { ports, runFixer } = casePorts(r, { runTests: async () => other });
    await runIt(r, ports, gh(r));
    expect(runFixer).not.toHaveBeenCalled();
    expect(finished(r, "reproduce")).toBe("needs_person");
    expect(delivered(r)).not.toMatch(/could not reproduce/);
  });

  it("says a case without a proof has none, and never claims it could not reproduce", async () => {
    const r = setup(confirmed({ proofContent: undefined } as Partial<Finding>));
    const runTests = vi.fn(async () => PASSED);
    const { ports, runFixer } = casePorts(r, { runTests });
    await runIt(r, ports, gh(r));
    expect(runTests).not.toHaveBeenCalled();
    expect(runFixer).not.toHaveBeenCalled();
    expect(delivered(r)).toMatch(/^no proof test came with this repo_bug case/);
    expect(delivered(r)).not.toMatch(/could not reproduce/);
    expect(readEffects(r.paths.replayGithub(WS))).toEqual([]);
  });

  it("parks the fix when the Fixer deletes or edits the proof test", async () => {
    const r = setup();
    const { ports } = casePorts(r, {
      runFixer: async () => {
        writeFileSync(path.join(r.dir, MAIN), FIXED);
        writeFileSync(path.join(r.dir, PROOF), "class OwnerPetsProofTests {}\n");
        return { final_text: "", outcome: { status: "completed" }, exit_classification: "success", session_id: "s" };
      },
    });
    await runIt(r, ports, gh(r));
    expect(finished(r, "change")).toBe("needs_person");
    expect(lines(r).findLast((l) => l.event === "narrate" && l.stage === "change")?.why).toContain("proof_test_changed");
    expect(readEffects(r.paths.replayGithub(WS))).toEqual([]);
  });

  it("needs the proof test to pass after the fix", async () => {
    const r = setup();
    const failing: TestRun = { exitCode: 1, failingTests: ["OwnerPetsProofTests.petsOfNewOwner"], durationMs: 1, timedOut: false, ranTests: true };
    const { ports } = casePorts(r, { runVerifyTests: async () => failing });
    await runIt(r, ports, gh(r));
    expect(finished(r, "verify")).toBe("needs_person");
    expect(readEffects(r.paths.replayGithub(WS)).filter((e) => e.kind === "pr")).toEqual([]);
  });

  it("survives a crash right after the proof test is written: no second write, no duplicate effect", async () => {
    const r = setup();
    let written: () => void = () => undefined;
    const wrote = new Promise<void>((resolve) => {
      written = resolve;
    });
    const crashing = casePorts(r, {
      // Stands in for the kill: the file is on disk, the journal still says "started".
      writeProof: async (proof) => {
        await writeProofFile(r.dir, proof, POLICY, inBase(r.dir, r.base));
        written();
        return new Promise(() => undefined);
      },
    });
    void runIt(r, crashing.ports, gh(r));
    await wrote;

    const { ports } = casePorts(r);
    const outcome = await runIt(r, ports, gh(r));
    expect(outcome.status).toBe("succeeded");
    expect(outcome.resumeMessage).toMatch(/^Resumed case .* at Reproduce/);
    const takeover = lines(r).find((l) => l.event === "step.takeover" && l.step === "write-proof");
    expect(takeover).toBeDefined();
    expect(lines(r).find((l) => l.event === "step.finished" && l.step === "write-proof")).toMatchObject({ idempotentSkip: true });
    const effects = readEffects(r.paths.replayGithub(WS));
    expect(duplicateEffects(effects)).toEqual([]);
    expect(effects.filter((e) => e.kind === "pr")).toHaveLength(1);
    const sha = effects.find((e) => e.kind === "push")?.key.split("@")[1] ?? "";
    expect(committed(r, sha)).toContain(`A\t${PROOF}`);
  });

  it("keeps the proof test through restart-from Change: restored, not written twice, still in the PR", async () => {
    const r = setup();
    const { ports } = casePorts(r);
    await runIt(r, ports, gh(r));
    const again = await runIt(r, ports, gh(r), { ...r.payload, restart: { fromStage: "change", count: 1 } });
    expect(again.status).toBe("succeeded");
    const writes = lines(r).filter((l) => l.event === "step.finished" && l.step === "write-proof");
    expect(writes.at(-1)).toMatchObject({ stage: "change", idempotentSkip: true });
    expect(readFileSync(path.join(r.dir, PROOF), "utf8")).toBe(PROOF_TEST);
    expect(duplicateEffects(readEffects(r.paths.replayGithub(WS)))).toEqual([]);
  });
});
