import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DockerSandbox, type DockerSandboxPolicy, type Sandbox } from "@future-agi/omega-core";
import { PREFETCH_TIMEOUT_MS, REPRODUCE_REASON_LINES, TEST_RUN_TIMEOUT_MS } from "../constants.js";
import { dockerBinary, requireDocker } from "../config/docker.js";
import type { TestRun } from "../schemas/case.js";

export type { TestRun } from "../schemas/case.js";

export interface SandboxSpec {
  readonly image: string;
  readonly cpus: number;
  readonly memory: string;
}

/**
 * The case's Maven cache and HOME, inside the worktree (the only folder the sandbox mounts), ignored by git:
 * `.nc/m2` (the local repository the prefetch fills) and `.nc/home` (a writable HOME for the build).
 */
export const CACHE_DIR = ".nc";
const CONTAINER_ROOT = "/workspace";
const M2 = `${CACHE_DIR}/m2`;
const HOME = `${CACHE_DIR}/home`;
const PREFETCH_MARKER = "prefetch.json";

/** HOME and the local Maven repository inside the container (Maven 3.9 reads MAVEN_ARGS). */
const MAVEN_ENV: Readonly<Record<string, string>> = {
  HOME: `${CONTAINER_ROOT}/${HOME}`,
  MAVEN_ARGS: `-Dmaven.repo.local=${CONTAINER_ROOT}/${M2}`,
};

/** Create the cache folders (git ignores everything in them). */
export function ensureCacheDir(worktree: string): void {
  mkdirSync(path.join(worktree, M2), { recursive: true });
  mkdirSync(path.join(worktree, HOME), { recursive: true });
  writeFileSync(path.join(worktree, CACHE_DIR, ".gitignore"), "*\n");
}

/**
 * The build and test container (SPEC §8): Omega's DockerSandbox with no network, nothing inherited from our
 * environment and no secrets. Only the worktree is mounted; the Maven cache in it is read-only (it is filled by
 * the prefetch), HOME is writable. Omega runs the container as our own non-root uid:gid.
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
    env: { ...MAVEN_ENV },
    cpus: spec.cpus,
    memory: spec.memory,
    timeoutMs: TEST_RUN_TIMEOUT_MS,
    // Mounted read-only; fingerprinted by metadata only (a Maven repository is large).
    antiLeak: { readOnlyPaths: [M2], commandMutationMetadataOnlyPaths: [path.resolve(worktree, M2)] },
  };
  assertSafeTestPolicy(policy);
  return policy;
}

/**
 * The dependency prefetch container: network on (it downloads), but nothing inherited and no secrets, the
 * worktree read-only, and only `.nc` (the Maven cache and HOME) writable.
 */
export function prefetchSandboxPolicy(spec: SandboxSpec, worktree: string, dockerExecutable?: string): DockerSandboxPolicy {
  const readOnly = readdirSync(worktree).filter((name) => name !== CACHE_DIR).sort((a, b) => a.localeCompare(b));
  const policy: DockerSandboxPolicy = {
    mode: "docker",
    ...(dockerExecutable === undefined ? {} : { dockerExecutable }),
    image: spec.image,
    root: worktree,
    network: "full",
    inheritEnv: false,
    secretEnv: [],
    env: { HOME: MAVEN_ENV["HOME"] ?? "" },
    cpus: spec.cpus,
    memory: spec.memory,
    timeoutMs: PREFETCH_TIMEOUT_MS,
    antiLeak: { readOnlyPaths: readOnly, commandMutationMetadataOnlyPaths: readOnly.map((n) => path.resolve(worktree, n)) },
  };
  if (policy.inheritEnv !== false || (policy.secretEnv ?? []).length > 0) {
    throw new Error("the prefetch container must not inherit the environment or receive secrets");
  }
  return policy;
}

export function createPrefetchSandbox(spec: SandboxSpec, worktree: string, dockerExecutable: string = requireDocker(dockerBinary())): Sandbox {
  ensureCacheDir(worktree);
  return new DockerSandbox(prefetchSandboxPolicy(spec, worktree, dockerExecutable));
}

/** The repo's test command as the sandbox runs it: the image's `mvn` (./mvnw downloads Maven), always offline. */
export function offlineCommand(command: string): string {
  const trimmed = command.trim();
  const mvn = trimmed.startsWith("./mvnw ") || trimmed === "./mvnw" ? `mvn${trimmed.slice("./mvnw".length)}` : trimmed;
  if (!mvn.startsWith("mvn ") && mvn !== "mvn") {
    return mvn;
  }
  return mvn.split(/\s+/).includes("-o") ? mvn : `mvn -o${mvn.slice(3)}`;
}

/** sha256 of every pom.xml in the worktree (path and content), outside the cache, git and build output. */
export function pomHash(worktree: string): string | undefined {
  const skip = new Set([CACHE_DIR, ".git", "target", "node_modules"]);
  const poms: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
      const full = path.join(dir, name);
      if (skip.has(name)) {
        continue;
      }
      if (statSync(full).isDirectory()) {
        walk(full);
      } else if (name === "pom.xml") {
        poms.push(full);
      }
    }
  };
  walk(worktree);
  if (poms.length === 0) {
    return undefined;
  }
  const hash = createHash("sha256");
  for (const p of poms) {
    hash.update(path.relative(worktree, p)).update("\0").update(readFileSync(p)).update("\0");
  }
  return hash.digest("hex");
}

export interface PrefetchResult {
  readonly status: "fetched" | "reused" | "skipped";
  readonly pomHash?: string;
  readonly reason?: string;
  readonly idempotentSkip?: boolean;
}

/**
 * Download the Maven dependencies once per pom hash (`mvn dependency:go-offline` into `.nc/m2`), so every test run
 * can be offline. A marker with the pom hash says the cache is current; a changed pom fetches again.
 */
export async function prefetchDependencies(input: { readonly sandbox: Pick<Sandbox, "run">; readonly worktree: string }): Promise<PrefetchResult> {
  const hash = pomHash(input.worktree);
  if (hash === undefined) {
    return { status: "skipped", reason: "no pom.xml: nothing to prefetch" };
  }
  ensureCacheDir(input.worktree);
  const marker = path.join(input.worktree, CACHE_DIR, PREFETCH_MARKER);
  if (existsSync(marker) && (JSON.parse(readFileSync(marker, "utf8")) as { pomHash?: unknown }).pomHash === hash) {
    return { status: "reused", pomHash: hash, idempotentSkip: true };
  }
  const command = `mvn -B -q dependency:go-offline -Dmaven.repo.local=${CONTAINER_ROOT}/${M2}`;
  const result = await input.sandbox.run({ command: "sh", args: ["-c", command], timeoutMs: PREFETCH_TIMEOUT_MS });
  if (result.exitCode !== 0) {
    throw new Error(`dependency prefetch failed (exit ${result.exitCode}): ${lastLines(`${result.stdout}\n${result.stderr}`, 5)}`);
  }
  writeFileSync(`${marker}.tmp`, `${JSON.stringify({ pomHash: hash })}\n`);
  renameSync(`${marker}.tmp`, marker);
  return { status: "fetched", pomHash: hash };
}

/** The last `n` non-empty lines of an output. */
export function lastLines(output: string, n: number = REPRODUCE_REASON_LINES): string {
  return output.split("\n").filter((l) => l.trim() !== "").slice(-n).join("\n");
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
  ensureCacheDir(worktree);
  return new DockerSandbox(testSandboxPolicy(spec, worktree, dockerExecutable));
}

/** Run the repo's test command once in the sandbox and record the exact failing tests. */
export async function runTestsOnce(sandbox: Pick<Sandbox, "run">, command: string): Promise<TestRun> {
  return (await runTestsWithOutput(sandbox, command)).run;
}

/** One run, plus its combined output (the excerpt the Detective and Tirion read, as data). */
export async function runTestsWithOutput(sandbox: Pick<Sandbox, "run">, command: string): Promise<{ run: TestRun; output: string }> {
  const started = Date.now();
  const result = await sandbox.run({ command: "sh", args: ["-c", offlineCommand(command)], timeoutMs: TEST_RUN_TIMEOUT_MS });
  const output = `${result.stdout}\n${result.stderr}`;
  const failingTests = parseFailingTests(output);
  const ranTests = output.includes("Tests run:") || failingTests.length > 0;
  const couldNotRun = result.exitCode !== 0 && !ranTests;
  return {
    run: {
      exitCode: result.exitCode, failingTests, durationMs: Date.now() - started, timedOut: result.timedOut, ranTests,
      ...(couldNotRun ? { reason: lastLines(output) } : {}),
    },
    output,
  };
}

/** A run that exited non-zero without any Surefire result: no test ran (a build, download or sandbox problem). */
export function couldNotRun(run: TestRun): boolean {
  return run.exitCode !== 0 && !(run.ranTests ?? run.failingTests.length > 0);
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

export type ReproOutcome = "passed" | "failed" | "flaky" | "could_not_run";

export interface Classification {
  readonly outcome: ReproOutcome;
  /** could_not_run: the last output lines of the first run that could not run. */
  readonly reason?: string;
  /** Fail in every run. */
  readonly failingTests: readonly string[];
  /** Fail in some runs and pass in others. */
  readonly flakyTests: readonly string[];
}

/**
 * Three runs decide: a run with no test results = could not run (never a test failure); all pass = could not
 * reproduce; all fail = real failure; mixed = flaky (never auto-skipped).
 */
export function classifyRuns(runs: readonly TestRun[]): Classification {
  if (runs.length === 0) {
    throw new Error("classifyRuns needs at least one run");
  }
  const broken = runs.find(couldNotRun);
  if (broken !== undefined) {
    return { outcome: "could_not_run", reason: broken.reason ?? `exit ${broken.exitCode} with no test results`, failingTests: [], flakyTests: [] };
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
