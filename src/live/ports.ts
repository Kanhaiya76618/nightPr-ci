import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Sandbox } from "@future-agi/omega-core";
import { FAILING_OUTPUT_FILE, FAILING_OUTPUT_MAX_CHARS } from "../constants.js";
import type { Lesson } from "../memory/lessons.js";
import { fetchMissingArtifacts } from "../reproduce/maven-deps.js";
import { couldNotRun, mavenCacheDir, prefetchDependencies, runTestsWithOutput, type SandboxSpec } from "../reproduce/reproducer.js";
import { recordSandboxOwner, recoverStaleSandbox } from "../reproduce/sandbox-recovery.js";
import type { DockerRun } from "../witness/witness.js";
import type { ChangeSet, TestRun, TirionResult } from "../schemas/case.js";
import type { ScreenInput, SentinelContext, SentinelPorts } from "../sentinel/types.js";
import type { CasePorts } from "../stages/context.js";
import { commitWorktree, readChangeSet } from "../tools/changeset.js";
import type { FixerRun, FixerRunOptions } from "../tools/tirion.js";
import { runSonarCheck, type AnalyzeFn, type McpServerConfig, type SonarCheckResult } from "../verify/sonar-check.js";
import { sonarCloudClient, waitForCloudGate, type CloudGateResult } from "../verify/sonar-cloud.js";
import { fileAt } from "./git.js";

/**
 * The live CasePorts: the same ports the replay recording answers, backed by Docker (network none), Tirion
 * headless, git in the case worktree, the SonarQube MCP Server and SonarQube Cloud. What a later run needs
 * (the failing-output excerpt) is written to the case folder, so a resumed case reads it back.
 */
export type SonarMcpRunner = <T>(server: McpServerConfig, use: (analyze: AnalyzeFn) => Promise<T>) => Promise<T>;

export interface LivePortsInput {
  readonly worktree: string;
  readonly caseDir: string;
  /** The commit the worktree started at: the ChangeSet is base..HEAD. */
  readonly baseSha: string;
  readonly screenInput: ScreenInput;
  readonly sentinelContext: SentinelContext;
  readonly sentinel: SentinelPorts;
  readonly sandboxSpec: SandboxSpec;
  readonly testCommand: string;
  readonly sandbox: (spec: SandboxSpec, worktree: string, mavenCache?: string) => Pick<Sandbox, "run">;
  /** The dependency prefetch container (network on; a scratch copy of the poms and the cache); unset: no prefetch. */
  readonly prefetchSandbox?: (spec: SandboxSpec, scratch: string, cacheDir: string) => Pick<Sandbox, "run">;
  /** The prefetch's offline check container (network none, the cache read-only); unset: no prefetch. */
  readonly prefetchCheckSandbox?: (spec: SandboxSpec, scratch: string, cacheDir: string) => Pick<Sandbox, "run">;
  /** `cache/<ws>/<repo>/m2` and the prefetch's scratch folders. */
  readonly mavenCacheRoot: string;
  readonly mavenScratchRoot: string;
  /** The docker CLI: on a takeover, finds and removes a dead worker's leftover sandbox containers. */
  readonly docker?: DockerRun;
  readonly tirion: (options: FixerRunOptions) => Promise<FixerRun>;
  readonly tirionOptions: Omit<FixerRunOptions, "worktree" | "caseDir" | "task">;
  /** Set when the repo has a SonarQube project, a token and a pinned MCP image. */
  readonly sonar?: {
    readonly token: string;
    readonly organization: string;
    readonly projectKey: string;
    readonly mcpImage?: string;
    /** Absolute path of the docker binary that starts the MCP server container. */
    readonly docker?: string;
    readonly mcp: SonarMcpRunner;
  };
  readonly fetchImpl: typeof fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly recallLessons: (query: string) => Promise<readonly Lesson[]>;
  readonly commitMessage: string;
}

/** Marks the failing-output excerpt as one of a run that could not run: a later run with test results replaces it. */
const COULD_NOT_RUN_MARK = `${FAILING_OUTPUT_FILE}.could-not-run`;

/**
 * Keep the first failing run's output. An excerpt of a run that could not run (missing artifacts, before self-heal)
 * gives way to the first run that ran tests, so the Detective reads the real failure.
 */
function keepExcerpt(caseDir: string, run: TestRun, output: string): void {
  const excerptFile = path.join(caseDir, FAILING_OUTPUT_FILE);
  const mark = path.join(caseDir, COULD_NOT_RUN_MARK);
  if (run.exitCode === 0 || (existsSync(excerptFile) && !existsSync(mark))) {
    return;
  }
  if (existsSync(excerptFile) && couldNotRun(run)) {
    return;
  }
  mkdirSync(caseDir, { recursive: true });
  writeFileSync(excerptFile, output.slice(-FAILING_OUTPUT_MAX_CHARS), "utf8");
  if (couldNotRun(run)) {
    writeFileSync(mark, "");
  } else {
    rmSync(mark, { force: true });
  }
}

/** The prefetch and self-heal ports, when both prefetch containers are set. */
function mavenPorts(input: LivePortsInput): Pick<CasePorts, "prefetch" | "fetchArtifacts"> {
  const { prefetchSandbox, prefetchCheckSandbox } = input;
  if (prefetchSandbox === undefined || prefetchCheckSandbox === undefined) {
    return {};
  }
  const shared = { worktree: input.worktree, cacheRoot: input.mavenCacheRoot, scratchRoot: input.mavenScratchRoot };
  const sandbox = (scratch: string, cacheDir: string) => prefetchSandbox(input.sandboxSpec, scratch, cacheDir);
  return {
    prefetch: () => prefetchDependencies({
      ...shared, sandbox, checkSandbox: (scratch, cacheDir) => prefetchCheckSandbox(input.sandboxSpec, scratch, cacheDir),
    }),
    fetchArtifacts: (coordinates) => fetchMissingArtifacts({ ...shared, sandbox, coordinates }),
  };
}

export function livePorts(input: LivePortsInput): CasePorts {
  const excerptFile = path.join(input.caseDir, FAILING_OUTPUT_FILE);
  const tests = async (): Promise<TestRun> => {
    // Who runs the sandbox, written before Omega's lease: what a takeover checks before clearing a stale one.
    recordSandboxOwner(input.caseDir, input.worktree);
    const cache = mavenCacheDir(input.mavenCacheRoot, input.worktree);
    const { run, output } = await runTestsWithOutput(input.sandbox(input.sandboxSpec, input.worktree, cache), input.testCommand);
    keepExcerpt(input.caseDir, run, output);
    return run;
  };
  return {
    screenInput: input.screenInput,
    sentinelContext: input.sentinelContext,
    sentinel: input.sentinel,
    runTests: tests,
    ...mavenPorts(input),
    recoverSandbox: () => recoverStaleSandbox({
      worktree: input.worktree, caseDir: input.caseDir, ...(input.docker === undefined ? {} : { docker: input.docker }),
    }),
    get failingOutput(): string {
      return existsSync(excerptFile) ? readFileSync(excerptFile, "utf8") : "";
    },
    // Night Bisect needs a known green commit; live cases don't have one yet, so Investigate skips it.
    probe: async (sha) => {
      throw new Error(`no live bisect probe for ${sha}`);
    },
    runFixer: (task) => fixer(input, task),
    readChangeSet: () => changeSetOf(input),
    runVerifyTests: tests,
    sonarCheck: (changeSet) => sonarCheck(input, changeSet),
    cloudGate: (prNumber, headSha) => cloudGate(input, prNumber, headSha),
    recallLessons: input.recallLessons,
  };
}

async function fixer(input: LivePortsInput, task: string): Promise<TirionResult> {
  const run = await input.tirion({ ...input.tirionOptions, worktree: input.worktree, caseDir: input.caseDir, task });
  return run.result;
}

async function changeSetOf(input: LivePortsInput): Promise<ChangeSet> {
  await commitWorktree(input.worktree, input.commitMessage);
  return readChangeSet(input.worktree, input.baseSha);
}

async function sonarCheck(input: LivePortsInput, changeSet: ChangeSet): Promise<SonarCheckResult> {
  const sonar = input.sonar;
  if (sonar === undefined) {
    return { status: "skipped", newIssues: [], reason: "no SonarQube project and token for this repo" };
  }
  if (sonar.mcpImage === undefined) {
    return { status: "skipped", newIssues: [], reason: "no pinned SonarQube MCP Server image (NC_SONAR_MCP_IMAGE)" };
  }
  if (sonar.docker === undefined) {
    return { status: "skipped", newIssues: [], reason: "no docker binary for the SonarQube MCP Server (set NC_DOCKER_PATH)" };
  }
  const files = await Promise.all(changeSet.files.filter((f) => f.status !== "D").map(async (f) => ({
    path: f.path,
    base: await fileAt(input.worktree, changeSet.baseSha, f.path),
    fix: readFileSync(path.join(input.worktree, f.path), "utf8"),
  })));
  const server: McpServerConfig = {
    command: sonar.docker,
    args: ["run", "--init", "-i", "--rm", "-e", "SONARQUBE_TOKEN", "-e", "SONARQUBE_ORG", sonar.mcpImage],
    env: { SONARQUBE_TOKEN: sonar.token, SONARQUBE_ORG: sonar.organization, PATH: process.env["PATH"] ?? "" },
  };
  try {
    return await sonar.mcp(server, (analyze) => runSonarCheck(files, analyze));
  } catch (error) {
    return { status: "skipped", newIssues: [], reason: `SonarQube MCP Server unavailable: ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function cloudGate(input: LivePortsInput, prNumber: number, headSha: string): Promise<CloudGateResult> {
  const sonar = input.sonar;
  if (sonar === undefined) {
    return { status: "timed_out", reason: "no SonarQube Cloud project and token for this repo", failedConditions: [] };
  }
  return waitForCloudGate(sonarCloudClient(sonar.token, input.fetchImpl), { projectKey: sonar.projectKey, prNumber, headSha }, input.sleep);
}
