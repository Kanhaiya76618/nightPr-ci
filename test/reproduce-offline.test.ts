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
  CACHE_DIR, EFFECTIVE_POM, MAVEN_CACHE_MOUNT, OFFLINE_CHECK_COMMAND, PREFETCH_COMMAND, PREFETCH_COMPLETE, classifyRuns, mavenCacheDir,
  migrateCaseCache, offlineCommand, pomHash, prefetchCheckSetup, prefetchDependencies, prefetchSetup, runTestsWithOutput, testSandboxMounts,
  testSandboxPolicy, type TestRun,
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

  it("runs tests with network none, a writable HOME and the shared Maven cache mounted read-only", async () => {
    const cache = "/nc/cache/ws/repo/m2/abc";
    const policy = testSandboxPolicy(spec, "/work/ws/case", undefined, cache);
    expect(policy).toMatchObject({
      network: "none", inheritEnv: false, secretEnv: [],
      env: {
        HOME: `/workspace/${CACHE_DIR}/home`,
        MAVEN_ARGS: `-Dmaven.repo.local=/workspace/${CACHE_DIR}/m2-local -Dmaven.repo.local.tail=${MAVEN_CACHE_MOUNT}`,
      },
    });
    expect(policy.antiLeak).toBeUndefined();
    expect(testSandboxMounts(cache)).toEqual(["--mount", `type=bind,src=${cache},dst=${MAVEN_CACHE_MOUNT},readonly`]);
    expect(testSandboxMounts(undefined)).toEqual([]);
    expect(testSandboxPolicy(spec, "/work/ws/case").env?.["MAVEN_ARGS"]).toBe(`-Dmaven.repo.local=/workspace/${CACHE_DIR}/m2-local`);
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
  const root = (): string => mkdtempSync(path.join(tmpdir(), "nc-prefetch-"));
  function worktree(pom = "<project/>"): string {
    const dir = root();
    writeFileSync(path.join(dir, "pom.xml"), pom);
    mkdirSync(path.join(dir, "src"));
    mkdirSync(path.join(dir, ".devcontainer"));
    mkdirSync(path.join(dir, ".mvn", "wrapper"), { recursive: true });
    writeFileSync(path.join(dir, ".mvn", "maven.config"), "-B\n");
    writeFileSync(path.join(dir, ".mvn", "wrapper", "maven-wrapper.jar"), "jar");
    return dir;
  }

  /**
   * Prefetch (network on) and offline-check (network none) sandbox factories that record what they were given and
   * what the scratch folder held. The effective-pom step writes a pom naming surefire 3.2.5.
   */
  function recording(exitCode: number, stdout = "", checkExitCode = 0) {
    const seen: { root: string; cacheDir: string; files: string[]; command: string; network: "full" | "none" }[] = [];
    const make = (network: "full" | "none", code: number) => (scratch: string, cacheDir: string) => ({
      run: async (c: { command: string; args?: readonly string[] }) => {
        const files = ["pom.xml", ".mvn/maven.config", ".mvn/wrapper/maven-wrapper.jar", "src"].filter((f) => existsSync(path.join(scratch, f)));
        const command = c.args?.[1] ?? "";
        seen.push({ root: scratch, cacheDir, files, command, network });
        if (command.includes("effective-pom")) {
          writeFileSync(path.join(scratch, EFFECTIVE_POM), "<plugin><artifactId>maven-surefire-plugin</artifactId><version>3.2.5</version></plugin>");
        }
        return { exitCode: code, stdout, stderr: "", timedOut: false };
      },
    });
    return { seen, factory: make("full", exitCode), check: make("none", checkExitCode) };
  }

  it("never mounts the worktree: a scratch copy of the poms (and .mvn configs, never the wrapper), the cache the only other mount", async () => {
    const dir = worktree();
    const cacheRoot = path.join(root(), "cache", "ws", "repo", "m2");
    const scratchRoot = path.join(root(), "scratch");
    const { seen, factory, check } = recording(0);
    const r = await prefetchDependencies({ worktree: dir, cacheRoot, scratchRoot, sandbox: factory, checkSandbox: check });
    expect(r).toMatchObject({ status: "fetched", cacheDir: path.join(cacheRoot, r.pomHash ?? "") });
    expect(seen.map((s) => s.files)).toEqual(seen.map(() => ["pom.xml", ".mvn/maven.config"]));
    expect(seen.map((s) => [s.network, s.command])).toEqual([
      ["full", PREFETCH_COMMAND],
      ["full", expect.stringContaining(":effective-pom -Doutput=/workspace/")],
      ["full", `mvn -B -q dependency:get -Dartifact=org.apache.maven.surefire:surefire-junit-platform:3.2.5 -Dtransitive=true -Dmaven.repo.local=${MAVEN_CACHE_MOUNT}`],
      ["none", OFFLINE_CHECK_COMMAND],
    ]);
    expect(PREFETCH_COMMAND).toBe(
      `mvn -B -q dependency:go-offline dependency:resolve dependency:resolve-plugins -DincludeScope=test -Dmaven.repo.local=${MAVEN_CACHE_MOUNT}`,
    );
    expect(OFFLINE_CHECK_COMMAND).toMatch(/^mvn -B -o -q dependency:resolve -DincludeScope=test /);
    expect(new Set(seen.map((s) => s.root)).size).toBe(1);
    expect(existsSync(seen[0]?.root ?? "")).toBe(false);
    const checkSetup = prefetchCheckSetup(spec, seen[0]?.root ?? "", seen[0]?.cacheDir ?? "");
    expect(checkSetup.policy).toMatchObject({ network: "none", inheritEnv: false, secretEnv: [] });
    expect(checkSetup.mounts).toEqual(["--mount", `type=bind,src=${r.cacheDir ?? ""},dst=${MAVEN_CACHE_MOUNT},readonly`]);
    const { policy, mounts } = prefetchSetup(spec, seen[0]?.root ?? "", seen[0]?.cacheDir ?? "");
    expect(policy).toMatchObject({ network: "full", inheritEnv: false, secretEnv: [], env: { HOME: "/workspace/.home" } });
    expect([policy.root, ...mounts].some((m) => m.includes(dir))).toBe(false);
    expect(mounts).toEqual(["--mount", `type=bind,src=${r.cacheDir ?? ""},dst=${MAVEN_CACHE_MOUNT}`]);
  });

  it("writes the complete marker only after the downloads and the offline check pass; a second case with the same pom reuses the cache", async () => {
    const cacheRoot = path.join(root(), "m2");
    const scratchRoot = path.join(root(), "scratch");
    const failing = recording(1, "Could not resolve dependencies");
    await expect(prefetchDependencies({ worktree: worktree(), cacheRoot, scratchRoot, sandbox: failing.factory, checkSandbox: failing.check }))
      .rejects.toThrow(/dependency prefetch failed \(exit 1\): Could not resolve dependencies/);
    const hash = pomHash(worktree()) ?? "";
    expect(existsSync(path.join(cacheRoot, hash, PREFETCH_COMPLETE))).toBe(false);
    expect(existsSync(failing.seen[0]?.root ?? "")).toBe(false);
    const offlineFails = recording(0, "Cannot access central in offline mode", 1);
    expect(await prefetchDependencies({ worktree: worktree(), cacheRoot, scratchRoot, sandbox: offlineFails.factory, checkSandbox: offlineFails.check }))
      .toMatchObject({ status: "incomplete", reason: expect.stringContaining("offline check failed (exit 1)") });
    expect(existsSync(path.join(cacheRoot, hash, PREFETCH_COMPLETE))).toBe(false);
    const ok = recording(0);
    const prefetch = (pom?: string) => prefetchDependencies({ worktree: worktree(pom), cacheRoot, scratchRoot, sandbox: ok.factory, checkSandbox: ok.check });
    expect(await prefetch()).toMatchObject({ status: "fetched" });
    expect(existsSync(path.join(cacheRoot, hash, PREFETCH_COMPLETE))).toBe(true);
    expect(await prefetch()).toMatchObject({ status: "reused", idempotentSkip: true, cacheDir: path.join(cacheRoot, hash) });
    expect(ok.seen).toHaveLength(4);
    expect(await prefetch("<project><version>2</version></project>")).toMatchObject({ status: "fetched" });
    expect(ok.seen).toHaveLength(8);
    expect(mavenCacheDir(cacheRoot, worktree())).toBe(path.join(cacheRoot, hash));
  });

  it("skips a repo without a pom", async () => {
    const { factory, check } = recording(0);
    const r = await prefetchDependencies({ worktree: root(), cacheRoot: root(), scratchRoot: root(), sandbox: factory, checkSandbox: check });
    expect(r).toMatchObject({ status: "skipped" });
  });

  it("moves an old per-case cache into the shared one, without marking it complete", () => {
    const dir = worktree();
    mkdirSync(path.join(dir, CACHE_DIR, "m2", "org", "x"), { recursive: true });
    writeFileSync(path.join(dir, CACHE_DIR, "m2", "org", "x", "x.jar"), "jar");
    const cacheDir = path.join(root(), "m2", "h");
    expect(migrateCaseCache(dir, cacheDir)).toBe(true);
    expect(readFileSync(path.join(cacheDir, "org", "x", "x.jar"), "utf8")).toBe("jar");
    expect(existsSync(path.join(dir, CACHE_DIR, "m2"))).toBe(false);
    expect(existsSync(path.join(cacheDir, PREFETCH_COMPLETE))).toBe(false);
    expect(migrateCaseCache(dir, cacheDir)).toBe(false);
  });
});
