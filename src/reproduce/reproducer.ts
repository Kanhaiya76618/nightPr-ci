import { DockerSandbox, type DockerSandboxPolicy, type Sandbox } from "@future-agi/omega-core";
import { TEST_RUN_TIMEOUT_MS } from "../constants.js";
import { dockerBinary, requireDocker } from "../config/docker.js";
import type { TestRun } from "../schemas/case.js";

export type { TestRun } from "../schemas/case.js";

export interface SandboxSpec {
  readonly image: string;
  readonly cpus: number;
  readonly memory: string;
}

/**
 * The build and test container (SPEC §8): Omega's DockerSandbox with no network, nothing inherited from our
 * environment and no secrets. Only the worktree is mounted.
 */
export function testSandboxPolicy(spec: SandboxSpec, worktree: string, dockerExecutable?: string): DockerSandboxPolicy {
  const policy: DockerSandboxPolicy = {
    mode: "docker",
    ...(dockerExecutable === undefined ? {} : { dockerExecutable }),
    image: spec.image,
    root: worktree,
    network: "none",
    inheritEnv: false,
    secretEnv: [],
    env: {},
    cpus: spec.cpus,
    memory: spec.memory,
    timeoutMs: TEST_RUN_TIMEOUT_MS,
  };
  assertSafeTestPolicy(policy);
  return policy;
}

/** Guard rules "network" and "container secrets": refuse a test container that could call out or see a secret. */
export function assertSafeTestPolicy(policy: DockerSandboxPolicy): void {
  if (policy.network !== "none") {
    throw new Error(`test container must run with network none, not ${policy.network ?? "(unset)"}`);
  }
  if (policy.inheritEnv !== false || (policy.secretEnv ?? []).length > 0) {
    throw new Error("test container must not inherit the environment or receive secrets");
  }
}

/** The test container, run by the docker binary at an absolute path (never looked up on PATH). */
export function createTestSandbox(spec: SandboxSpec, worktree: string, dockerExecutable: string = requireDocker(dockerBinary())): Sandbox {
  return new DockerSandbox(testSandboxPolicy(spec, worktree, dockerExecutable));
}

/** Run the repo's test command once in the sandbox and record the exact failing tests. */
export async function runTestsOnce(sandbox: Pick<Sandbox, "run">, command: string): Promise<TestRun> {
  return (await runTestsWithOutput(sandbox, command)).run;
}

/** One run, plus its combined output (the excerpt the Detective and Tirion read, as data). */
export async function runTestsWithOutput(sandbox: Pick<Sandbox, "run">, command: string): Promise<{ run: TestRun; output: string }> {
  const started = Date.now();
  const result = await sandbox.run({ command: "sh", args: ["-c", command], timeoutMs: TEST_RUN_TIMEOUT_MS });
  const output = `${result.stdout}\n${result.stderr}`;
  return {
    run: { exitCode: result.exitCode, failingTests: parseFailingTests(output), durationMs: Date.now() - started, timedOut: result.timedOut },
    output,
  };
}

const MAVEN_ERROR = "[ERROR]";

/**
 * Failing test ids from Maven Surefire output: `[ERROR]   OwnerControllerTests.testFoo:42 Status expected...`.
 * Parsed by hand (no regex), so a hostile log line can't make it backtrack.
 */
export function parseFailingTests(output: string): string[] {
  const ids = output.split("\n").flatMap((raw) => {
    const line = raw.trim();
    if (!line.startsWith(MAVEN_ERROR)) {
      return [];
    }
    const token = line.slice(MAVEN_ERROR.length).trim().split(/\s/)[0] ?? "";
    const id = token.includes(":") ? token.slice(0, token.indexOf(":")) : token;
    const dot = id.lastIndexOf(".");
    const looksLikeTest = dot > 0 && dot < id.length - 1 && !id.includes("/") && /^[A-Za-z_$][\w$.]*$/.test(id);
    return looksLikeTest ? [id] : [];
  });
  return [...new Set(ids)];
}

export type ReproOutcome = "passed" | "failed" | "flaky";

export interface Classification {
  readonly outcome: ReproOutcome;
  /** Fail in every run. */
  readonly failingTests: readonly string[];
  /** Fail in some runs and pass in others. */
  readonly flakyTests: readonly string[];
}

/** Three runs decide: all pass = could not reproduce; all fail = real failure; mixed = flaky (never auto-skipped). */
export function classifyRuns(runs: readonly TestRun[]): Classification {
  if (runs.length === 0) {
    throw new Error("classifyRuns needs at least one run");
  }
  const counts = new Map<string, number>();
  for (const run of runs) {
    for (const t of new Set(run.failingTests)) {
      counts.set(t, (counts.get(t) ?? 0) + 1);
    }
  }
  const failingTests = [...counts].filter(([, n]) => n === runs.length).map(([t]) => t).sort((a, b) => a.localeCompare(b));
  const flakyTests = [...counts].filter(([, n]) => n < runs.length).map(([t]) => t).sort((a, b) => a.localeCompare(b));
  const failedRuns = runs.filter((r) => r.exitCode !== 0).length;
  let outcome: ReproOutcome = "flaky";
  if (failedRuns === 0) {
    outcome = "passed";
  } else if (failedRuns === runs.length && flakyTests.length === 0) {
    outcome = "failed";
  }
  return { outcome, failingTests, flakyTests };
}
