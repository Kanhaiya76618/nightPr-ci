import { createHash } from "node:crypto";
import {
  copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { DockerSandbox, type DockerSandboxPolicy, type Sandbox } from "@future-agi/omega-core";
import { PREFETCH_TIMEOUT_MS, REPRODUCE_REASON_LINES, TEST_RUN_TIMEOUT_MS } from "../constants.js";
import { dockerBinary, requireDocker } from "../config/docker.js";
import type { TestRun } from "../schemas/case.js";
import { parseMissingArtifacts, parseSurefireVersions } from "./coordinates.js";

export type { TestRun } from "../schemas/case.js";

export interface SandboxSpec {
  readonly image: string;
  readonly cpus: number;
  readonly memory: string;
}

/**
 * The case's own build folders, inside the worktree (the sandbox's root), ignored by git: `.nc/home` (a writable
 * HOME) and `.nc/m2-local` (a writable local Maven repository, for what the build itself writes). The dependencies
 * come from the shared cache (`cache/<ws>/<repo>/m2/<pom sha256>/`), mounted read-only at /m2 as Maven 3.9's
 * read-only "tail" repository. `.nc/m2` is where an older crew kept a per-case cache (see migrateCaseCache).
 */
export const CACHE_DIR = ".nc";
const CONTAINER_ROOT = "/workspace";
const OLD_M2 = `${CACHE_DIR}/m2`;
const LOCAL_M2 = `${CACHE_DIR}/m2-local`;
const HOME = `${CACHE_DIR}/home`;
/** Where the shared Maven cache is mounted in the container. */
export const MAVEN_CACHE_MOUNT = "/m2";
/** Written in a shared cache folder only after the downloads exited 0 and the offline check passed. */
export const PREFETCH_COMPLETE = ".nightcrawler-complete";
/** The prefetch: dependencies (test scope included) and plugins, into the shared cache. */
export const PREFETCH_COMMAND =
  `mvn -B -q dependency:go-offline dependency:resolve dependency:resolve-plugins -DincludeScope=test -Dmaven.repo.local=${MAVEN_CACHE_MOUNT}`;
/** Where the prefetch writes the effective pom in its scratch folder (it reads the surefire version from it). */
export const EFFECTIVE_POM = ".nc-effective-pom.xml";
/** Pinned, so the prefetch never runs whatever help plugin is newest. */
const HELP_PLUGIN = "org.apache.maven.plugins:maven-help-plugin:3.5.1";
const EFFECTIVE_POM_COMMAND = `mvn -B -q ${HELP_PLUGIN}:effective-pom -Doutput=${CONTAINER_ROOT}/${EFFECTIVE_POM} -Dmaven.repo.local=${MAVEN_CACHE_MOUNT}`;
/** Surefire loads its JUnit Platform provider at test time: dependency:go-offline does not fetch it. */
const SUREFIRE_PROVIDER = "org.apache.maven.surefire:surefire-junit-platform";
/**
 * The check before the complete marker: resolve every dependency offline, with the cache as the read-only tail
 * repository, exactly as a test run sees it (network none).
 */
export const OFFLINE_CHECK_COMMAND =
  `mvn -B -o -q dependency:resolve -DincludeScope=test -Dmaven.repo.local=${CONTAINER_ROOT}/.m2-local -Dmaven.repo.local.tail=${MAVEN_CACHE_MOUNT}`;
const PREFETCH_REASON_LINES = 5;

/** `mvn dependency:get` of one coordinate (already checked to be `g:a:v[:type[:classifier]]`) into the shared cache. */
export function dependencyGetCommand(coordinate: string): string {
  return `mvn -B -q dependency:get -Dartifact=${coordinate} -Dtransitive=true -Dmaven.repo.local=${MAVEN_CACHE_MOUNT}`;
}
/** `.mvn` files the prefetch may copy (settings only: never `.mvn/wrapper` or extension jars). */
const MVN_CONFIGS = [".mvn/maven.config", ".mvn/jvm.config"];

/** Create the case's build folders (git ignores everything in them). */
export function ensureCacheDir(worktree: string): void {
  mkdirSync(path.join(worktree, LOCAL_M2), { recursive: true });
  mkdirSync(path.join(worktree, HOME), { recursive: true });
  writeFileSync(path.join(worktree, CACHE_DIR, ".gitignore"), "*\n");
}

/** A `docker create --mount` value, quoted the way Docker's CSV parser reads it. */
function bindMount(src: string, dst: string, readonly: boolean): string[] {
  if (/[\0\n\r]/.test(src)) {
    throw new Error("a mount path contains an invalid character");
  }
  const value = src.includes(",") || src.includes('"') ? `"${src.replace(/"/g, '""')}"` : src;
  return ["--mount", `type=bind,src=${value},dst=${dst}${readonly ? ",readonly" : ""}`];
}

/** The shared Maven cache, read-only, for a test run (none when there is no cache yet). */
export function testSandboxMounts(mavenCache: string | undefined): string[] {
  return mavenCache === undefined ? [] : bindMount(path.resolve(mavenCache), MAVEN_CACHE_MOUNT, true);
}

/**
 * The build and test container (SPEC §8): Omega's DockerSandbox with no network, nothing inherited from our
 * environment and no secrets. The worktree is the root; the shared Maven cache is a read-only tail repository.
 * Omega runs the container as our own non-root uid:gid.
 */
export function testSandboxPolicy(spec: SandboxSpec, worktree: string, dockerExecutable?: string, mavenCache?: string): DockerSandboxPolicy {
  const tail = mavenCache === undefined ? "" : ` -Dmaven.repo.local.tail=${MAVEN_CACHE_MOUNT}`;
  const policy: DockerSandboxPolicy = {
    mode: "docker",
    ...(dockerExecutable === undefined ? {} : { dockerExecutable }),
    image: spec.image,
    root: worktree,
    network: "none",
    inheritEnv: false,
    secretEnv: [],
    env: { HOME: `${CONTAINER_ROOT}/${HOME}`, MAVEN_ARGS: `-Dmaven.repo.local=${CONTAINER_ROOT}/${LOCAL_M2}${tail}` },
    cpus: spec.cpus,
    memory: spec.memory,
    timeoutMs: TEST_RUN_TIMEOUT_MS,
  };
  assertSafeTestPolicy(policy);
  return policy;
}

/**
 * The dependency prefetch container: its root is a scratch copy of the poms (never the worktree), the shared cache
 * folder its only other mount (writable), network on, nothing inherited and no secrets.
 */
export function prefetchSetup(spec: SandboxSpec, scratch: string, cacheDir: string, dockerExecutable?: string): { policy: DockerSandboxPolicy; mounts: string[] } {
  const policy: DockerSandboxPolicy = {
    mode: "docker",
    ...(dockerExecutable === undefined ? {} : { dockerExecutable }),
    image: spec.image,
    root: scratch,
    network: "full",
    inheritEnv: false,
    secretEnv: [],
    env: { HOME: `${CONTAINER_ROOT}/.home` },
    cpus: spec.cpus,
    memory: spec.memory,
    timeoutMs: PREFETCH_TIMEOUT_MS,
  };
  if (policy.inheritEnv !== false || (policy.secretEnv ?? []).length > 0) {
    throw new Error("the prefetch container must not inherit the environment or receive secrets");
  }
  return { policy, mounts: bindMount(path.resolve(cacheDir), MAVEN_CACHE_MOUNT, false) };
}

/**
 * Omega 1.5.0's DockerSandbox mounts only its root; its execution option `verifierPolicyMountArgs` adds `docker
 * create` mount arguments (marked internal in Omega, pinned version). Used for the shared Maven cache only.
 */
function dockerSandbox(policy: DockerSandboxPolicy, mounts: readonly string[]): Sandbox {
  const execution: ConstructorParameters<typeof DockerSandbox>[1] = { verifierPolicyMountArgs: mounts };
  return mounts.length === 0 ? new DockerSandbox(policy) : new DockerSandbox(policy, execution);
}

export function createPrefetchSandbox(spec: SandboxSpec, scratch: string, cacheDir: string, dockerExecutable: string = requireDocker(dockerBinary())): Sandbox {
  const { policy, mounts } = prefetchSetup(spec, scratch, cacheDir, dockerExecutable);
  return dockerSandbox(policy, mounts);
}

/**
 * The prefetch's offline check container: the same scratch copy of the poms as its root, network none, nothing
 * inherited, no secrets, and the shared cache mounted read-only (as a test run mounts it).
 */
export function prefetchCheckSetup(spec: SandboxSpec, scratch: string, cacheDir: string, dockerExecutable?: string): { policy: DockerSandboxPolicy; mounts: string[] } {
  const policy: DockerSandboxPolicy = {
    mode: "docker",
    ...(dockerExecutable === undefined ? {} : { dockerExecutable }),
    image: spec.image,
    root: scratch,
    network: "none",
    inheritEnv: false,
    secretEnv: [],
    env: { HOME: `${CONTAINER_ROOT}/.home` },
    cpus: spec.cpus,
    memory: spec.memory,
    timeoutMs: PREFETCH_TIMEOUT_MS,
  };
  assertSafeTestPolicy(policy);
  return { policy, mounts: bindMount(path.resolve(cacheDir), MAVEN_CACHE_MOUNT, true) };
}

export function createPrefetchCheckSandbox(spec: SandboxSpec, scratch: string, cacheDir: string, dockerExecutable: string = requireDocker(dockerBinary())): Sandbox {
  const { policy, mounts } = prefetchCheckSetup(spec, scratch, cacheDir, dockerExecutable);
  return dockerSandbox(policy, mounts);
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

/** Every pom.xml in the worktree, relative and sorted, outside our folders, git and build output; symlinks skipped. */
export function pomFiles(worktree: string): string[] {
  const skip = new Set([CACHE_DIR, ".git", "target", "node_modules"]);
  const poms: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
      const full = path.join(dir, name);
      const info = lstatSync(full);
      if (skip.has(name) || info.isSymbolicLink()) {
        continue;
      }
      if (info.isDirectory()) {
        walk(full);
      } else if (name === "pom.xml" && info.isFile()) {
        poms.push(path.relative(worktree, full));
      }
    }
  };
  walk(worktree);
  return poms;
}

/** sha256 of every pom.xml in the worktree (path and content). */
export function pomHash(worktree: string): string | undefined {
  const poms = pomFiles(worktree);
  if (poms.length === 0) {
    return undefined;
  }
  const hash = createHash("sha256");
  for (const p of poms) {
    hash.update(p).update("\0").update(readFileSync(path.join(worktree, p))).update("\0");
  }
  return hash.digest("hex");
}

/** The shared Maven cache for this worktree's poms, when it exists (it is mounted read-only into test runs). */
export function mavenCacheDir(cacheRoot: string, worktree: string): string | undefined {
  const hash = existsSync(worktree) ? pomHash(worktree) : undefined;
  const dir = hash === undefined ? undefined : path.join(cacheRoot, hash);
  return dir !== undefined && existsSync(dir) ? dir : undefined;
}

/**
 * One-time migration: an older crew's per-case cache (`.nc/m2` in the worktree) moves into the shared cache for the
 * current pom hash. It is not marked complete: the next prefetch fills what is missing. True when it moved.
 */
export function migrateCaseCache(worktree: string, cacheDir: string): boolean {
  const old = path.join(worktree, OLD_M2);
  if (!existsSync(old)) {
    return false;
  }
  mkdirSync(path.dirname(cacheDir), { recursive: true });
  if (existsSync(cacheDir)) {
    cpSync(old, cacheDir, { recursive: true, force: false, errorOnExist: false });
  } else {
    try {
      renameSync(old, cacheDir);
    } catch {
      cpSync(old, cacheDir, { recursive: true });
    }
  }
  rmSync(old, { recursive: true, force: true });
  rmSync(path.join(worktree, CACHE_DIR, "prefetch.json"), { force: true });
  return true;
}

/** A scratch folder with copies of the poms and `.mvn` settings files only (regular files, no symlinks). */
export function scratchCopy(worktree: string, scratchRoot: string, poms: readonly string[]): string {
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(path.join(scratchRoot, "prefetch-"));
  const configs = MVN_CONFIGS.filter((f) => existsSync(path.join(worktree, f)) && lstatSync(path.join(worktree, f)).isFile());
  for (const rel of [...poms, ...configs]) {
    mkdirSync(path.dirname(path.join(scratch, rel)), { recursive: true });
    copyFileSync(path.join(worktree, rel), path.join(scratch, rel));
  }
  mkdirSync(path.join(scratch, ".home"));
  return scratch;
}

export interface PrefetchResult {
  /** incomplete: the downloads ran but the offline check failed, so no marker (test runs self-heal what is missing). */
  readonly status: "fetched" | "reused" | "skipped" | "incomplete";
  readonly pomHash?: string;
  readonly cacheDir?: string;
  readonly reason?: string;
  readonly idempotentSkip?: boolean;
}

export interface PrefetchInput {
  readonly worktree: string;
  /** `cache/<ws>/<repo>/m2`: one folder per pom hash under it, shared by every case of the repo. */
  readonly cacheRoot: string;
  /** Where per-run scratch folders go (deleted afterwards). */
  readonly scratchRoot: string;
  /** The prefetch container for a scratch folder and the cache folder it fills. */
  readonly sandbox: (scratch: string, cacheDir: string) => Pick<Sandbox, "run">;
  /** The offline check container (network none, the cache read-only) on the same scratch folder and cache. */
  readonly checkSandbox: (scratch: string, cacheDir: string) => Pick<Sandbox, "run">;
}

type Run = (command: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

function runner(sandbox: Pick<Sandbox, "run">): Run {
  return (command) => sandbox.run({ command: "sh", args: ["-c", command], timeoutMs: PREFETCH_TIMEOUT_MS });
}

async function mustPass(run: Run, command: string, what: string): Promise<void> {
  const result = await run(command);
  if (result.exitCode !== 0) {
    throw new Error(`${what} failed (exit ${result.exitCode}): ${lastLines(`${result.stdout}\n${result.stderr}`, PREFETCH_REASON_LINES)}`);
  }
}

/** The downloads: dependencies and plugins, then the surefire JUnit Platform provider for each surefire version in the effective pom. */
async function download(run: Run, scratch: string): Promise<void> {
  await mustPass(run, PREFETCH_COMMAND, "dependency prefetch");
  await mustPass(run, EFFECTIVE_POM_COMMAND, "dependency prefetch (effective pom)");
  const effective = path.join(scratch, EFFECTIVE_POM);
  const versions = existsSync(effective) ? parseSurefireVersions(readFileSync(effective, "utf8")) : [];
  for (const version of versions) {
    await mustPass(run, dependencyGetCommand(`${SUREFIRE_PROVIDER}:${version}`), "dependency prefetch (surefire provider)");
  }
}

/**
 * Download the Maven dependencies once per pom hash into the shared cache, so every test run can be offline. The
 * containers see only a scratch copy of the poms, never the worktree. The complete marker is written only after the
 * downloads exit 0 and an offline `dependency:resolve` passes with network none; a case whose cache is complete
 * skips the prefetch. A failed offline check leaves no marker (the next case prefetches again).
 */
export async function prefetchDependencies(input: PrefetchInput): Promise<PrefetchResult> {
  const poms = pomFiles(input.worktree);
  const hash = pomHash(input.worktree);
  if (hash === undefined) {
    return { status: "skipped", reason: "no pom.xml: nothing to prefetch" };
  }
  const cacheDir = path.join(input.cacheRoot, hash);
  migrateCaseCache(input.worktree, cacheDir);
  const marker = path.join(cacheDir, PREFETCH_COMPLETE);
  if (existsSync(marker)) {
    return { status: "reused", pomHash: hash, cacheDir, idempotentSkip: true };
  }
  mkdirSync(cacheDir, { recursive: true });
  const scratch = scratchCopy(input.worktree, input.scratchRoot, poms);
  try {
    await download(runner(input.sandbox(scratch, cacheDir)), scratch);
    const check = await runner(input.checkSandbox(scratch, cacheDir))(OFFLINE_CHECK_COMMAND);
    if (check.exitCode !== 0) {
      const reason = `offline check failed (exit ${check.exitCode}): ${lastLines(`${check.stdout}\n${check.stderr}`, PREFETCH_REASON_LINES)}`;
      return { status: "incomplete", pomHash: hash, cacheDir, reason };
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  writeFileSync(`${marker}.tmp`, `${JSON.stringify({ pomHash: hash, at: new Date().toISOString() })}\n`);
  renameSync(`${marker}.tmp`, marker);
  return { status: "fetched", pomHash: hash, cacheDir };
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
export function createTestSandbox(
  spec: SandboxSpec,
  worktree: string,
  dockerExecutable: string = requireDocker(dockerBinary()),
  mavenCache?: string,
): Sandbox {
  ensureCacheDir(worktree);
  return dockerSandbox(testSandboxPolicy(spec, worktree, dockerExecutable, mavenCache), testSandboxMounts(mavenCache));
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
  const missing = couldNotRun ? parseMissingArtifacts(output) : [];
  return {
    run: {
      exitCode: result.exitCode, failingTests, durationMs: Date.now() - started, timedOut: result.timedOut, ranTests,
      ...(couldNotRun ? { reason: lastLines(output) } : {}),
      ...(missing.length > 0 ? { missingArtifacts: missing } : {}),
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
