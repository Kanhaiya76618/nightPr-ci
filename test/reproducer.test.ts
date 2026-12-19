import { describe, expect, it } from "vitest";
import {
  assertSafeTestPolicy,
  classifyRuns,
  parseFailingTests,
  runTestsOnce,
  testSandboxPolicy,
  type TestRun,
} from "../src/reproduce/reproducer.js";

const spec = { image: "maven:3.9-eclipse-temurin-17", cpus: 2, memory: "3g" };
const run = (exitCode: number, failingTests: string[]): TestRun => ({ exitCode, failingTests, durationMs: 1, timedOut: false });

describe("test sandbox policy (threat model T1)", () => {
  it("has no network, no inherited environment and no secrets", () => {
    const policy = testSandboxPolicy(spec, "/work/ws/case");
    expect(policy).toMatchObject({ mode: "docker", network: "none", inheritEnv: false, secretEnv: [], env: {}, root: "/work/ws/case" });
  });

  it("refuses a container with network or secrets", () => {
    const base = testSandboxPolicy(spec, "/w");
    expect(() => assertSafeTestPolicy({ ...base, network: "full" })).toThrow(/network none/);
    expect(() => assertSafeTestPolicy({ ...base, secretEnv: ["GITHUB_TOKEN"] })).toThrow(/secrets/);
    expect(() => assertSafeTestPolicy({ ...base, inheritEnv: true })).toThrow(/inherit/);
  });
});

describe("parseFailingTests", () => {
  it("reads Surefire's failing test ids and ignores other errors", () => {
    const out = [
      "[ERROR] Failures: ",
      "[ERROR]   OwnerControllerTests.testProcessCreationFormHasErrors:91 Status expected:<200> but was:<302>",
      "[ERROR]   OwnerControllerTests.testProcessCreationFormHasErrors:91 again",
      "[ERROR] Tests run: 40, Failures: 1",
      "[ERROR] /src/main/java/A.java:[1,2] cannot find symbol",
      "[INFO] BUILD FAILURE",
    ].join("\n");
    expect(parseFailingTests(out)).toEqual(["OwnerControllerTests.testProcessCreationFormHasErrors"]);
  });

  it("stays fast on a long hostile line", () => {
    const start = performance.now();
    expect(parseFailingTests(`[ERROR] ${"a.".repeat(50_000)}!`)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(200);
  });
});

describe("classifyRuns (tests x3)", () => {
  it("calls three passing runs 'passed' (could not reproduce)", () => {
    expect(classifyRuns([run(0, []), run(0, []), run(0, [])]).outcome).toBe("passed");
  });

  it("calls the same failure three times 'failed'", () => {
    expect(classifyRuns([run(1, ["T.a"]), run(1, ["T.a"]), run(1, ["T.a"])])).toEqual({ outcome: "failed", failingTests: ["T.a"], flakyTests: [] });
  });

  it("calls a test that fails in some runs 'flaky'", () => {
    expect(classifyRuns([run(1, ["T.a"]), run(0, []), run(1, ["T.a"])])).toEqual({ outcome: "flaky", failingTests: [], flakyTests: ["T.a"] });
    const mixed = classifyRuns([run(1, ["T.a", "T.b"]), run(1, ["T.a"]), run(1, ["T.a"])]);
    expect(mixed).toEqual({ outcome: "flaky", failingTests: ["T.a"], flakyTests: ["T.b"] });
  });

  it("needs at least one run", () => {
    expect(() => classifyRuns([])).toThrow(/at least one run/);
  });
});

describe("runTestsOnce", () => {
  it("runs the command through the sandbox and records failing tests", async () => {
    const calls: unknown[] = [];
    const sandbox = {
      run: async (cmd: unknown) => {
        calls.push(cmd);
        return { exitCode: 1, stdout: "[ERROR]   T.a:3 boom", stderr: "", timedOut: false };
      },
    };
    const result = await runTestsOnce(sandbox, "./mvnw -q test");
    expect(result).toMatchObject({ exitCode: 1, failingTests: ["T.a"], timedOut: false });
    expect(calls[0]).toMatchObject({ command: "sh", args: ["-c", "./mvnw -q test"] });
  });
});
