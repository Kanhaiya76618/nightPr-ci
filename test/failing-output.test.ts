import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import { FAILING_OUTPUT_FILE, FAILING_OUTPUT_MAX_CHARS } from "../src/constants.js";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { caseFromFixture, fixtureDir, loadFixture } from "../src/replay/fixture.js";
import { replayPorts } from "../src/replay/ports.js";
import {
  NO_OUTPUT_FOR_ATTEMPT, readFailingOutput, trimFailingOutput, writeFailingOutput,
} from "../src/reproduce/failing-output.js";
import { runTestsWithOutput, type TestRun } from "../src/reproduce/reproducer.js";
import type { CaseContext, CasePorts } from "../src/stages/context.js";
import { ReplayGithub } from "../src/tools/replay-github.js";
import { stageTools } from "../src/workflow/case-workflow.js";
import { loadCheckpoint, rewindCheckpoint, saveCheckpoint, type SavedCheckpoint } from "../src/workflow/checkpoint.js";
import { runCase } from "../src/workflow/run-case.js";

const WS = "petclinic-team";
const REPO = "petclinic-night";

/** A real-looking Surefire run: Maven noise around one failing test. */
const MAVEN_LOG = [
  "[INFO] Scanning for projects...",
  "[INFO] Downloading from central: https://repo.maven.apache.org/maven2/org/x/x.pom",
  "[INFO] --- surefire:3.2.5:test (default-test) @ spring-petclinic ---",
  "[INFO] Running org.springframework.samples.petclinic.owner.OwnerControllerTests",
  "2026-12-21T10:34:00.000Z  INFO 1 --- [main] o.s.b.t.c.SpringBootTestContextBootstrapper : noise",
  "[ERROR] Tests run: 12, Failures: 1, Errors: 0, Skipped: 0, Time elapsed: 1.2 s <<< FAILURE! -- in org.springframework.samples.petclinic.owner.OwnerControllerTests",
  "[ERROR] org.springframework.samples.petclinic.owner.OwnerControllerTests.testShowOwner -- Time elapsed: 0.1 s <<< FAILURE!",
  "java.lang.AssertionError: Status expected:<200> but was:<404>",
  "\tat org.springframework.test.util.AssertionErrors.fail(AssertionErrors.java:59)",
  "\tat org.springframework.test.util.AssertionErrors.assertEquals(AssertionErrors.java:122)",
  ...Array.from({ length: 40 }, (_, i) => `\tat frame.Number${i}(F.java:${i})`),
  "[INFO] ",
  "[INFO] Results:",
  "[INFO] ",
  "[ERROR] Failures: ",
  "[ERROR]   OwnerControllerTests.testShowOwner:120 Status expected:<200> but was:<404>",
  "[INFO] ",
  "[ERROR] Tests run: 40, Failures: 1, Errors: 0, Skipped: 0",
  "[INFO] BUILD FAILURE",
  "[INFO] Total time:  12.345 s",
  "[ERROR] Failed to execute goal org.apache.maven.plugins:maven-surefire-plugin:3.2.5:test (default-test) on project spring-petclinic",
  "[ERROR] -> [Help 1]",
].join("\n");

/** What the 10:34 run left behind: no header, Maven could not even start. */
const STALE = "mkdir: cannot create directory '/root': Permission denied\nwget: Failed to fetch https://x/apache-maven-3.9.9-bin.tar.gz\n";

const journals: SqliteOmegaDurableTaskJournalStore[] = [];
afterEach(() => {
  journals.splice(0).forEach((j) => j.close());
});

describe("the failing output is trimmed to what the Detective needs", () => {
  it("keeps the failing test names, assertion lines and the Surefire summary; drops Maven noise and long stacks", () => {
    const trimmed = trimFailingOutput(MAVEN_LOG);
    expect(trimmed).toContain("OwnerControllerTests.testShowOwner");
    expect(trimmed).toContain("java.lang.AssertionError: Status expected:<200> but was:<404>");
    expect(trimmed).toContain("[ERROR]   OwnerControllerTests.testShowOwner:120 Status expected:<200> but was:<404>");
    expect(trimmed).toContain("[ERROR] Tests run: 40, Failures: 1, Errors: 0, Skipped: 0");
    expect(trimmed).not.toContain("Downloading from central");
    expect(trimmed).not.toContain("SpringBootTestContextBootstrapper");
    expect(trimmed).not.toContain("frame.Number10");
    expect(trimmed.length).toBeLessThan(MAVEN_LOG.length / 2);
  });

  it("caps the size, keeping the end (the Results section)", () => {
    const many = Array.from({ length: 2_000 }, (_, i) => `[ERROR]   OwnerTests.test${i}:1 expected:<a> but was:<b>`).join("\n");
    const trimmed = trimFailingOutput(`${many}\n[ERROR] Tests run: 2000, Failures: 2000, Errors: 0, Skipped: 0`);
    expect(trimmed.length).toBeLessThanOrEqual(FAILING_OUTPUT_MAX_CHARS);
    expect(trimmed).toContain("Tests run: 2000, Failures: 2000");
  });

  it("falls back to the last lines when no test result is in the output", () => {
    expect(trimFailingOutput(STALE)).toContain("wget: Failed to fetch");
  });

  it("is attached to a failing run, not to a passing one", async () => {
    const sandbox = (exitCode: number, stdout: string) => ({ run: async () => ({ exitCode, stdout, stderr: "", timedOut: false }) });
    expect((await runTestsWithOutput(sandbox(1, MAVEN_LOG), "mvn test")).run.excerpt).toBe(trimFailingOutput(MAVEN_LOG));
    expect((await runTestsWithOutput(sandbox(0, "[INFO] Tests run: 3, Failures: 0"), "mvn test")).run.excerpt).toBeUndefined();
  });
});

describe("the failing-output file belongs to one attempt", () => {
  it("is written atomically with an attempt header and read back only for that attempt", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "nc-fo-")), FAILING_OUTPUT_FILE);
    writeFailingOutput(file, "attempt-1", "body one", new Date("2026-12-21T10:34:00Z"));
    expect(readFileSync(file, "utf8").split("\n")[0]).toBe("# nightcrawler failing-output attempt=attempt-1 at=2026-12-21T10:34:00.000Z");
    expect(readFailingOutput(file, "attempt-1")).toBe("body one");
    expect(readFailingOutput(file, "attempt-1@restart-1")).toBeUndefined();
    writeFileSync(file, STALE);
    expect(readFailingOutput(file, "attempt-1")).toBeUndefined();
    expect(readFailingOutput(`${file}.missing`, "attempt-1")).toBeUndefined();
    expect(existsSync(`${file}.tmp`)).toBe(false);
  });
});

describe("each Reproduce attempt replaces the file", () => {
  async function deps(paths: Paths, runs: (n: number) => Promise<TestRun>) {
    const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
    journals.push(journal);
    const fixture = loadFixture(fixtureDir(WS, REPO));
    const ports: CasePorts = { ...replayPorts(fixture), runTests: runs };
    const github = new ReplayGithub({ file: paths.replayGithub(WS), workspaceId: WS, latencyMs: 0 });
    return { paths, journal, github, log: new NightLog(paths, WS), fixture, ports };
  }
  const failing = (text: string): TestRun => ({
    exitCode: 1, failingTests: ["OwnerControllerTests.testShowOwner"], durationMs: 1, timedOut: false, ranTests: true, excerpt: text,
  });

  it("overwrites a stale file and the first attempt's output; the Detective never reads old text", async () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-fo-case-")));
    const payload = caseFromFixture(WS, REPO, loadFixture(fixtureDir(WS, REPO)), new Date());
    const file = path.join(paths.caseDir(WS, payload.caseId), FAILING_OUTPUT_FILE);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, STALE);

    await runCase(payload, await deps(paths, async () => failing("FIRST attempt: expected:<1> but was:<2>")));
    expect(readFileSync(file, "utf8")).toMatch(/^# nightcrawler failing-output attempt=attempt-1 at=/);
    expect(readFileSync(file, "utf8")).toContain("FIRST attempt");
    expect(readFileSync(file, "utf8")).not.toContain("/root");

    const cp = paths.checkpoint(WS, payload.caseId);
    saveCheckpoint(cp, rewindCheckpoint(loadCheckpoint(cp) as SavedCheckpoint, "reproduce") as SavedCheckpoint);
    const again = { ...payload, restart: { fromStage: "reproduce" as const, count: 1 } };
    const second = await deps(paths, async () => failing("SECOND attempt: expected:<3> but was:<4>"));
    await runCase(again, second);
    const text = readFileSync(file, "utf8");
    expect(text).toMatch(/^# nightcrawler failing-output attempt=attempt-1@restart-1 at=/);
    expect(text).toContain("SECOND attempt");
    expect(text).not.toContain("FIRST attempt");

    const ctx = { paths, payload: again, journal: second.journal, ports: second.ports } as unknown as CaseContext;
    const read = stageTools(ctx).find((t) => t.name === "nc_read_failing_output");
    expect(await read?.execute({}, undefined as never)).toContain("SECOND attempt");
    writeFileSync(file, STALE);
    expect(await read?.execute({}, undefined as never)).toBe(NO_OUTPUT_FOR_ATTEMPT);
    writeFailingOutput(file, "attempt-1", "FIRST attempt again");
    expect(await read?.execute({}, undefined as never)).toBe(NO_OUTPUT_FOR_ATTEMPT);
  });

  it("removes a previous attempt's file when this attempt passes", async () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-fo-pass-")));
    const payload = caseFromFixture(WS, REPO, loadFixture(fixtureDir(WS, REPO)), new Date());
    const file = path.join(paths.caseDir(WS, payload.caseId), FAILING_OUTPUT_FILE);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, STALE);
    const passed: TestRun = { exitCode: 0, failingTests: [], durationMs: 1, timedOut: false, ranTests: true };
    await runCase(payload, await deps(paths, async () => passed));
    expect(existsSync(file)).toBe(false);
  });

  it("replaces it with this attempt's output when the tests could not run", async () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-fo-cnr-")));
    const payload = caseFromFixture(WS, REPO, loadFixture(fixtureDir(WS, REPO)), new Date());
    const file = path.join(paths.caseDir(WS, payload.caseId), FAILING_OUTPUT_FILE);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "old run: OwnerControllerTests failed\n");
    const broken: TestRun = { exitCode: 1, failingTests: [], durationMs: 1, timedOut: false, ranTests: false, reason: "THIS attempt: no java", excerpt: "THIS attempt: no java" };
    await runCase(payload, await deps(paths, async () => broken));
    const text = readFileSync(file, "utf8");
    expect(text).toMatch(/^# nightcrawler failing-output attempt=attempt-1 at=/);
    expect(text).toContain("THIS attempt: no java");
    expect(text).not.toContain("old run");
  });
});
