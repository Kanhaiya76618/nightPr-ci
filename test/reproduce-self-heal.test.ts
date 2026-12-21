import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
import { MAVEN_CACHE_MOUNT, pomHash, runTestsWithOutput, type TestRun } from "../src/reproduce/reproducer.js";
import {
  fetchMissingArtifacts, MAX_MISSING_ARTIFACTS, parseMissingArtifacts, parseSurefireVersions, type ArtifactFetch,
} from "../src/reproduce/maven-deps.js";
import { SELF_HEAL_ROUNDS } from "../src/reproduce/self-heal.js";
import { livePorts, type LivePortsInput } from "../src/live/ports.js";

/** What the live petclinic run printed (Maven 3.9, offline, byte-buddy 1.14.19 not in the cache). */
const OFFLINE_MISSING = [
  "[INFO] Scanning for projects...",
  "[ERROR] Failed to execute goal on project spring-petclinic: Could not resolve dependencies for project org.springframework.samples:spring-petclinic:jar:3.4.0-SNAPSHOT",
  "[ERROR] dependency: net.bytebuddy:byte-buddy:jar:1.14.19 (runtime)",
  "[ERROR] \tCannot access spring-snapshots (https://repo.spring.io/snapshot) in offline mode and the artifact net.bytebuddy:byte-buddy:jar:1.14.19 has not been downloaded from it before.",
  "[ERROR] dependency: org.mockito:mockito-core:jar:5.11.0 (test) Cannot access central (https://repo.maven.apache.org/maven2) in offline mode",
  "[ERROR] Plugin org.apache.maven.plugins:maven-surefire-plugin:3.2.5 or one of its dependencies could not be resolved: Cannot access central in offline mode and the artifact org.apache.maven.surefire:surefire-junit-platform:jar:3.2.5 has not been downloaded from it before.",
  "[ERROR] The following artifacts could not be resolved: org.example:native-lib:jar:linux-x86_64:2.0 (absent): Cannot access central in offline mode",
  "[ERROR] -> [Help 1]",
].join("\n");

const SUREFIRE_FAIL = [
  "[ERROR] Tests run: 12, Failures: 1, Errors: 0, Skipped: 0",
  "[ERROR]   OwnerControllerTests.testShowOwner:120 Model attribute 'owner' was missing",
  "[INFO] BUILD FAILURE",
].join("\n");

describe("missing artifacts in an offline run", () => {
  it("reads the group:artifact:version coordinates of a sample offline-missing log", () => {
    expect(parseMissingArtifacts(OFFLINE_MISSING)).toEqual([
      "net.bytebuddy:byte-buddy:1.14.19",
      "org.mockito:mockito-core:5.11.0",
      "org.apache.maven.plugins:maven-surefire-plugin:3.2.5",
      "org.apache.maven.surefire:surefire-junit-platform:3.2.5",
      "org.example:native-lib:2.0:jar:linux-x86_64",
    ]);
  });

  it("ignores lines without the offline words, the project itself, URLs and times", () => {
    expect(parseMissingArtifacts("[ERROR] dependency: a.b:c:jar:1.0 (compile) failed to compile")).toEqual([]);
    expect(parseMissingArtifacts("12:30:45 Cannot access central (https://x:8080/m2) in offline mode")).toEqual([]);
    expect(parseMissingArtifacts("for project a.b:app:jar:1.0: in offline mode")).toEqual([]);
  });

  it("stays linear and capped on a hostile line", () => {
    const hostile = `in offline mode ${"a.b:c:jar:1.0 ".repeat(20_000)}${"x:".repeat(200_000)}`;
    const started = Date.now();
    const found = parseMissingArtifacts(hostile);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(found).toEqual(["a.b:c:1.0"]);
    const many = `in offline mode ${Array.from({ length: 200 }, (_, i) => `g.x:a${i}:jar:1.${i}`).join(" ")}`;
    expect(parseMissingArtifacts(many)).toHaveLength(MAX_MISSING_ARTIFACTS);
  });

  it("records them on a run that could not run, and only then", async () => {
    const sandbox = (stdout: string) => ({ run: async () => ({ exitCode: 1, stdout, stderr: "", timedOut: false }) });
    const { run } = await runTestsWithOutput(sandbox(OFFLINE_MISSING), "mvn -B test");
    expect(run.missingArtifacts).toContain("net.bytebuddy:byte-buddy:1.14.19");
    const ran = await runTestsWithOutput(sandbox(`${SUREFIRE_FAIL}\n${OFFLINE_MISSING}`), "mvn -B test");
    expect(ran.run.missingArtifacts).toBeUndefined();
  });

  it("reads the surefire versions of an effective pom", () => {
    const pom = [
      "<projects><project><build><pluginManagement><plugins><plugin>",
      "<groupId>org.apache.maven.plugins</groupId><artifactId>maven-surefire-plugin</artifactId><version>3.2.5</version>",
      "</plugin></plugins></pluginManagement><plugins>",
      "<plugin><artifactId>maven-compiler-plugin</artifactId><version>3.13.0</version></plugin>",
      "<plugin><artifactId>maven-surefire-plugin</artifactId>\n  <version>3.2.5</version></plugin>",
      "<plugin><artifactId>maven-surefire-plugin</artifactId><configuration/></plugin>",
      "<plugin><artifactId>maven-surefire-plugin</artifactId><version>${evil;rm -rf}</version></plugin>",
      "</plugins></build></project></projects>",
    ].join("\n");
    expect(parseSurefireVersions(pom)).toEqual(["3.2.5"]);
    expect(parseSurefireVersions("<project/>")).toEqual([]);
  });
});

describe("fetching the missing artifacts", () => {
  const root = (): string => mkdtempSync(path.join(tmpdir(), "nc-heal-"));

  it("fetches exactly the missing coordinates in the prefetch container, skipping what the cache has", async () => {
    const worktree = root();
    writeFileSync(path.join(worktree, "pom.xml"), "<project/>");
    mkdirSync(path.join(worktree, "src"));
    const cacheRoot = root();
    const cacheDir = path.join(cacheRoot, pomHash(worktree) ?? "");
    mkdirSync(path.join(cacheDir, "org", "mockito", "mockito-core", "5.11.0"), { recursive: true });
    writeFileSync(path.join(cacheDir, "org", "mockito", "mockito-core", "5.11.0", "mockito-core-5.11.0.jar"), "jar");
    const seen: { root: string; cacheDir: string; command: string; files: string[] }[] = [];
    const sandbox = (scratch: string, dir: string) => ({
      run: async (c: { command: string; args?: readonly string[] }) => {
        const command = c.args?.[1] ?? "";
        seen.push({ root: scratch, cacheDir: dir, command, files: ["pom.xml", "src"].filter((f) => existsSync(path.join(scratch, f))) });
        const bad = command.includes("nope");
        return { exitCode: bad ? 1 : 0, stdout: bad ? "Could not find artifact" : "", stderr: "", timedOut: false };
      },
    });
    const result = await fetchMissingArtifacts({
      worktree, cacheRoot, scratchRoot: root(), sandbox,
      coordinates: ["net.bytebuddy:byte-buddy:1.14.19", "org.mockito:mockito-core:5.11.0", "org.nope:nope:1.0", "bad;rm -rf /:x:1"],
    });
    expect(seen.map((s) => s.command)).toEqual([
      `mvn -B -q dependency:get -Dartifact=net.bytebuddy:byte-buddy:1.14.19 -Dtransitive=true -Dmaven.repo.local=${MAVEN_CACHE_MOUNT}`,
      `mvn -B -q dependency:get -Dartifact=org.nope:nope:1.0 -Dtransitive=true -Dmaven.repo.local=${MAVEN_CACHE_MOUNT}`,
    ]);
    expect(result).toEqual({
      fetched: ["net.bytebuddy:byte-buddy:1.14.19"],
      alreadyPresent: ["org.mockito:mockito-core:5.11.0"],
      failed: [
        { coordinate: "org.nope:nope:1.0", reason: "exit 1: Could not find artifact" },
        { coordinate: "bad;rm -rf /:x:1", reason: "not a Maven coordinate" },
      ],
    });
    expect(seen.every((s) => s.cacheDir === cacheDir && s.root !== worktree && !existsSync(s.root))).toBe(true);
    expect(seen[0]?.files).toEqual(["pom.xml"]);
  });
});

describe("live ports", () => {
  it("wire the prefetch with its offline check and the self-heal fetch; a run with test results replaces a could-not-run excerpt", async () => {
    const tmp = (): string => mkdtempSync(path.join(tmpdir(), "nc-heal-ports-"));
    const worktree = tmp();
    writeFileSync(path.join(worktree, "pom.xml"), "<project/>");
    const outputs = [OFFLINE_MISSING, `${OFFLINE_MISSING}\nsecond`, SUREFIRE_FAIL, OFFLINE_MISSING];
    const networks: string[] = [];
    const answering = (network: string) => () => ({
      run: async () => {
        networks.push(network);
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    });
    const input = {
      worktree, caseDir: tmp(), sandboxSpec: { image: "maven", cpus: 1, memory: "1g" }, testCommand: "mvn test",
      sandbox: () => ({ run: async () => ({ exitCode: 1, stdout: outputs.shift() ?? "", stderr: "", timedOut: false }) }),
      prefetchSandbox: answering("full"), prefetchCheckSandbox: answering("none"),
      mavenCacheRoot: tmp(), mavenScratchRoot: tmp(),
    } as unknown as LivePortsInput;
    const ports = livePorts(input);
    expect(await ports.prefetch?.()).toMatchObject({ status: "fetched" });
    expect(networks).toEqual(["full", "full", "none"]);
    expect(await ports.fetchArtifacts?.(["net.bytebuddy:byte-buddy:1.14.19"]))
      .toEqual({ fetched: ["net.bytebuddy:byte-buddy:1.14.19"], alreadyPresent: [], failed: [] });
    expect((await ports.runTests(1)).missingArtifacts).toContain("net.bytebuddy:byte-buddy:1.14.19");
    await ports.runTests(1);
    expect(ports.failingOutput).toContain("in offline mode");
    expect(ports.failingOutput).not.toContain("second");
    await ports.runTests(1);
    await ports.runTests(2);
    expect(ports.failingOutput).toContain("OwnerControllerTests.testShowOwner");
    expect(livePorts({ ...input, prefetchCheckSandbox: undefined } as unknown as LivePortsInput).prefetch).toBeUndefined();
  });
});

describe("the Reproduce stage heals a missing artifact", () => {
  const WS = "petclinic-team";
  const MISSING: TestRun = {
    exitCode: 1, failingTests: [], durationMs: 5, timedOut: false, ranTests: false,
    reason: "Cannot access spring-snapshots in offline mode", missingArtifacts: ["net.bytebuddy:byte-buddy:1.14.19"],
  };

  async function reproduceWith(runTests: (n: number) => Promise<TestRun>) {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-heal-case-")));
    const fixture = loadFixture(fixtureDir(WS, "petclinic-night"));
    const payload = caseFromFixture(WS, "petclinic-night", fixture, new Date());
    const fetches: string[][] = [];
    let testRuns = 0;
    const ports: CasePorts = {
      ...replayPorts(fixture),
      runTests: async (n) => {
        testRuns++;
        return runTests(n);
      },
      fetchArtifacts: async (coordinates): Promise<ArtifactFetch> => {
        fetches.push([...coordinates]);
        return { fetched: [...coordinates], alreadyPresent: [], failed: [] };
      },
    };
    const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
    try {
      const github = new ReplayGithub({ file: paths.replayGithub(WS), workspaceId: WS, latencyMs: 0 });
      await runCase(payload, { paths, journal, github, log: new NightLog(paths, WS), fixture, ports });
    } finally {
      journal.close();
    }
    const lines = readLog(paths, WS);
    return { fetches, testRuns, lines, reproduce: lines.find((l) => l.event === "stage.finished" && l.stage === "reproduce") };
  }

  it("fetches exactly the missing coordinates once, retries the run, and goes on with the healed result", async () => {
    const recorded = replayPorts(loadFixture(fixtureDir(WS, "petclinic-night")));
    let calls = 0;
    const { fetches, testRuns, lines, reproduce } = await reproduceWith(async (n) => (++calls === 1 ? MISSING : recorded.runTests(n)));
    expect(fetches).toEqual([["net.bytebuddy:byte-buddy:1.14.19"]]);
    expect(testRuns).toBe(4);
    expect(reproduce?.detail).not.toBe("needs_person");
    expect(lines.filter((l) => l.event === "step.finished" && String(l.step).startsWith("self-heal-")).map((l) => l.step))
      .toEqual(["self-heal-1", "self-heal-2"]);
    expect(lines.find((l) => l.event === "case.needs_person")).toBeUndefined();
  });

  it("retries at most twice, then says could_not_run as before", async () => {
    const { fetches, testRuns, lines, reproduce } = await reproduceWith(async () => MISSING);
    expect(SELF_HEAL_ROUNDS).toBe(2);
    expect(fetches).toEqual([["net.bytebuddy:byte-buddy:1.14.19"], ["net.bytebuddy:byte-buddy:1.14.19"]]);
    expect(testRuns).toBe(1 + SELF_HEAL_ROUNDS + 2);
    expect(reproduce?.detail).toBe("needs_person");
    expect(lines.find((l) => l.event === "case.needs_person")?.detail).toMatch(/^infra_error: the tests could not run[\s\S]*offline mode/);
  });
});
