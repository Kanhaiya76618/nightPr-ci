import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { caseFromFixture, fixtureDir, loadFixture } from "../src/replay/fixture.js";
import { replayPorts } from "../src/replay/ports.js";
import type { CasePorts } from "../src/stages/context.js";
import { ReplayGithub } from "../src/tools/replay-github.js";
import { runCase } from "../src/workflow/run-case.js";
import { readLog } from "./helpers.js";
import {
  CACHE_DIR, classifyRuns, offlineCommand, prefetchDependencies, prefetchSandboxPolicy, runTestsWithOutput, testSandboxPolicy, type TestRun,
} from "../src/reproduce/reproducer.js";

const spec = { image: "maven:3.9-eclipse-temurin-17", cpus: 2, memory: "3g" };

/** What case 0420a10596f5's sandbox printed: mvnw tried to download Maven, and no test ran. */
const NO_TESTS = [
  "wget: Failed to fetch https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/3.9.9/apache-maven-3.9.9-bin.tar.gz",
  "mkdir: cannot create directory '/root': Permission denied",
].join("\n");

const SUREFIRE = [
  "[INFO] Running org.springframework.samples.petclinic.owner.OwnerControllerTests",
  "[ERROR] Tests run: 12, Failures: 1, Errors: 0, Skipped: 0, Time elapsed: 1.2 s <<< FAILURE!",
  "[ERROR] Failures: ",
  "[ERROR]   OwnerControllerTests.testShowOwner:120 Model attribute 'owner' was missing",
  "[ERROR] Tests run: 40, Failures: 1, Errors: 0, Skipped: 0",
  "[INFO] BUILD FAILURE",
].join("\n");

const sandboxSaying = (stdout: string, exitCode = 1) => {
  const calls: { command: string; args?: readonly string[] }[] = [];
  return { calls, sandbox: { run: async (c: { command: string; args?: readonly string[] }) => {
    calls.push(c);
    return { exitCode, stdout, stderr: "", timedOut: false };
  } } };
};

describe("Reproduce is honest about what ran", () => {
  it("calls a run with no Surefire results could_not_run, with the last 30 lines as the reason", async () => {
    const { sandbox } = sandboxSaying(NO_TESTS);
    const { run } = await runTestsWithOutput(sandbox, "mvn -B -o test");
    expect(run).toMatchObject({ exitCode: 1, failingTests: [], ranTests: false });
    expect(run.reason).toContain("wget: Failed to fetch");
    const c = classifyRuns([run, run, run]);
    expect(c.outcome).toBe("could_not_run");
    expect(c.reason).toContain("mkdir: cannot create directory '/root'");
  });

  it("calls a real Surefire failure failed, with the test ids", async () => {
    const { sandbox } = sandboxSaying(SUREFIRE);
    const { run } = await runTestsWithOutput(sandbox, "mvn -B -o test");
    expect(run).toMatchObject({ exitCode: 1, failingTests: ["OwnerControllerTests.testShowOwner"], ranTests: true });
    expect(run.reason).toBeUndefined();
    expect(classifyRuns([run, run, run])).toMatchObject({ outcome: "failed", failingTests: ["OwnerControllerTests.testShowOwner"] });
  });

  it("keeps only the last 30 lines in the reason", async () => {
    const long = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n");
    const { run } = await runTestsWithOutput(sandboxSaying(long).sandbox, "mvn -B -o test");
    expect(run.reason?.split("\n")).toHaveLength(30);
    expect(run.reason?.startsWith("line 21")).toBe(true);
  });

  it("reads an older journaled run (no ranTests field) by its failing tests", () => {
    const old: TestRun = { exitCode: 1, failingTests: [], durationMs: 5, timedOut: false };
    expect(classifyRuns([old, old, old]).outcome).toBe("could_not_run");
  });
});

describe("Java tests run offline", () => {
  it("uses the image's mvn (never ./mvnw) and always -o", () => {
    expect(offlineCommand("./mvnw -q test")).toBe("mvn -o -q test");
    expect(offlineCommand("mvn -B -o test")).toBe("mvn -B -o test");
    expect(offlineCommand("mvn -B test")).toBe("mvn -o -B test");
    expect(offlineCommand("npm test")).toBe("npm test");
  });

  it("runs tests with network none, a writable HOME and the Maven cache read-only", async () => {
    const policy = testSandboxPolicy(spec, "/work/ws/case");
    expect(policy).toMatchObject({
      network: "none", inheritEnv: false, secretEnv: [],
      env: { HOME: `/workspace/${CACHE_DIR}/home`, MAVEN_ARGS: `-Dmaven.repo.local=/workspace/${CACHE_DIR}/m2` },
      antiLeak: { readOnlyPaths: [`${CACHE_DIR}/m2`] },
    });
    const { sandbox, calls } = sandboxSaying(SUREFIRE);
    await runTestsWithOutput(sandbox, "./mvnw test");
    expect(calls[0]?.args).toEqual(["-c", "mvn -o test"]);
  });
});

describe("the Reproduce stage", () => {
  it("sends a case whose tests could not run to Needs you as infra_error, never to Investigate; the prefetch runs once", async () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-cnr-")));
    const WS = "petclinic-team";
    const fixture = loadFixture(fixtureDir(WS, "petclinic-night"));
    const payload = caseFromFixture(WS, "petclinic-night", fixture, new Date());
    let prefetches = 0;
    const ports: CasePorts = {
      ...replayPorts(fixture),
      prefetch: async () => {
        prefetches++;
        return { status: "fetched", pomHash: "h" };
      },
      runTests: async () => (await runTestsWithOutput(sandboxSaying(NO_TESTS).sandbox, "mvn -B -o test")).run,
    };
    const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
    try {
      const github = new ReplayGithub({ file: paths.replayGithub(WS), workspaceId: WS, latencyMs: 0 });
      const outcome = await runCase(payload, { paths, journal, github, log: new NightLog(paths, WS), fixture, ports });
      expect(outcome.status).toBe("succeeded");
    } finally {
      journal.close();
    }
    expect(prefetches).toBe(1);
    const lines = readLog(paths, WS);
    const started = lines.filter((l) => l.event === "stage.started").map((l) => l.stage);
    expect(started).not.toContain("investigate");
    expect(started).toContain("deliver");
    expect(lines.find((l) => l.event === "case.needs_person")?.detail).toMatch(/^infra_error: the tests could not run[\s\S]*wget: Failed to fetch/);
    expect(lines.find((l) => l.event === "stage.finished" && l.stage === "reproduce")?.detail).toBe("needs_person");
  });
});

describe("dependency prefetch", () => {
  function worktree(pom = "<project/>"): string {
    const dir = mkdtempSync(path.join(tmpdir(), "nc-prefetch-"));
    writeFileSync(path.join(dir, "pom.xml"), pom);
    mkdirSync(path.join(dir, "src"));
    return dir;
  }

  it("runs with network, no secrets, the worktree read-only and only the cache writable", () => {
    const dir = worktree();
    const policy = prefetchSandboxPolicy(spec, dir);
    expect(policy).toMatchObject({ network: "full", inheritEnv: false, secretEnv: [], env: { HOME: `/workspace/${CACHE_DIR}/home` } });
    expect(policy.antiLeak?.readOnlyPaths).toEqual(["pom.xml", "src"]);
  });

  it("runs once per pom hash, and again when the pom changes", async () => {
    const dir = worktree();
    const { sandbox, calls } = sandboxSaying("", 0);
    expect(await prefetchDependencies({ sandbox, worktree: dir })).toMatchObject({ status: "fetched" });
    expect(await prefetchDependencies({ sandbox, worktree: dir })).toMatchObject({ status: "reused", idempotentSkip: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args?.[1]).toBe(`mvn -B -q dependency:go-offline -Dmaven.repo.local=/workspace/${CACHE_DIR}/m2`);
    writeFileSync(path.join(dir, "pom.xml"), "<project><version>2</version></project>");
    expect(await prefetchDependencies({ sandbox, worktree: dir })).toMatchObject({ status: "fetched" });
    expect(calls).toHaveLength(2);
    expect(readFileSync(path.join(dir, CACHE_DIR, ".gitignore"), "utf8")).toBe("*\n");
  });

  it("skips a repo without a pom, and fails plainly when the download fails", async () => {
    const none = mkdtempSync(path.join(tmpdir(), "nc-prefetch-"));
    expect(await prefetchDependencies({ sandbox: sandboxSaying("", 0).sandbox, worktree: none })).toMatchObject({ status: "skipped" });
    const dir = worktree();
    await expect(prefetchDependencies({ sandbox: sandboxSaying("Could not resolve dependencies", 1).sandbox, worktree: dir }))
      .rejects.toThrow(/dependency prefetch failed \(exit 1\): Could not resolve dependencies/);
    expect(existsSync(path.join(dir, CACHE_DIR, "prefetch.json"))).toBe(false);
  });
});
