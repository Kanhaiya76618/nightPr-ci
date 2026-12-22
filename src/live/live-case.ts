import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createProviderFromModel, type ModelProvider, type OmegaDurableTaskJournalStore, type Sandbox } from "@future-agi/omega-core";
import { z } from "zod";
import { errorText } from "../cli/output.js";
import { DEFAULT_FORBIDDEN_PATHS, DEFAULT_MAX_DIFF_LINES, type GuardPolicy } from "../guard/rules.js";
import type { NightLog } from "../log/night-log.js";
import { openLessonStore, recallLessons } from "../memory/lessons.js";
import type { Paths } from "../paths.js";
import { createPrefetchCheckSandbox, createPrefetchSandbox, createTestSandbox, type SandboxSpec } from "../reproduce/reproducer.js";
import type { CasePayload } from "../schemas/case.js";
import type { Config, WorkspaceConfig } from "../schemas/config.js";
import { mirrorReachability, runGitleaks } from "../sentinel/adapters.js";
import type { LeakFinding } from "../sentinel/types.js";
import { DEPENDENCY_COOLDOWN_HOURS } from "../constants.js";
import { LiveGithub } from "../tools/github-live.js";
import { DEFAULT_BRANCH_REF } from "../tools/github-port.js";
import type { CaseCandidate } from "../schedule/sources.js";
import { runTirion, type FixerRun, type FixerRunOptions } from "../tools/tirion.js";
import { withSonarMcp } from "../verify/sonar-check.js";
import { DEFAULT_GUARD_POLICY, runCase, type CaseOutcome } from "../workflow/run-case.js";
import { runCommand, toolRows, type RunCheck } from "./doctor.js";
import { ensureWorktree, fetchPullHead, git, mergeBase, pushCommit, revParse, syncMirror } from "./git.js";
import { CASE_META_EVENT, metaDetail } from "../store/case-meta.js";
import { signatureFor } from "../store/fingerprint.js";
import { livePorts, type LivePortsInput, type SonarMcpRunner } from "./ports.js";
import { huntWitnessPorts } from "./hunt-witness.js";
import { dockerRunner, type DockerRun } from "../witness/witness.js";
import { dockerBinary, findDocker, requireDocker, type DockerBinary } from "../config/docker.js";
import { liveScreenInput, liveSentinelPorts } from "./screen-input.js";

/**
 * A live case (`start --live`): the real adapters behind the same CasePorts, workflow, checkpoints and journal
 * as a replay case. A case is parked in Needs you (dead-lettered, not retried) only for a real block: a missing
 * secret or setting, or an adapter doctor says is down. Quarantine is decided by Screen inside the workflow.
 */
export interface LiveAdapters {
  /** Run a local tool check (`docker info`, `tirion --version`, ...); true on exit 0. */
  readonly run: RunCheck;
  /** GitHub REST, OSV, package registries and SonarQube Cloud. */
  readonly fetchImpl: typeof fetch;
  /** The git remote of a target repo. */
  readonly remoteUrl: (repo: string) => string;
  /** The no-network build and test container. */
  readonly sandbox: (spec: SandboxSpec, worktree: string, mavenCache?: string) => Pick<Sandbox, "run">;
  /** The dependency prefetch container (network on, no secrets, a scratch copy of the poms, never the worktree). */
  readonly prefetchSandbox?: (spec: SandboxSpec, scratch: string, cacheDir: string) => Pick<Sandbox, "run">;
  /** The prefetch's offline check container (network none, the cache read-only, the same scratch copy). */
  readonly prefetchCheckSandbox?: (spec: SandboxSpec, scratch: string, cacheDir: string) => Pick<Sandbox, "run">;
  readonly tirion: (options: FixerRunOptions) => Promise<FixerRun>;
  readonly gitleaks: (mirror: string, baseSha: string, headSha: string) => Promise<readonly LeakFinding[]>;
  readonly sonarMcp: SonarMcpRunner;
  readonly detective: (model: string, apiKey: string) => ModelProvider;
  readonly sleep: (ms: number) => Promise<void>;
  /** A pinned `sonarsource/sonarqube-mcp:<tag>`; without it Gate 4 is `skipped`. */
  readonly sonarMcpImage?: string;
  readonly tirionSettingsPath?: string;
  readonly tirionMcpConfig?: string;
  /** The docker CLI for the Witness (unset: the Witness gate does not run). */
  readonly docker?: DockerRun;
  /** The docker binary resolved at start-up to an absolute path (never looked up on PATH). */
  readonly dockerBinary: DockerBinary;
}

type Env = Readonly<Record<string, string | undefined>>;

/** The production adapters; options come from the environment (`NC_SONAR_MCP_IMAGE`, `NC_TIRION_*`). */
export function realAdapters(env: Env = process.env): LiveAdapters {
  const opt = (name: string): string | undefined => (env[name] === undefined || env[name] === "" ? undefined : env[name]);
  const image = opt("NC_SONAR_MCP_IMAGE");
  const settings = opt("NC_TIRION_SETTINGS_PATH");
  const mcp = opt("NC_TIRION_MCP_CONFIG");
  const binary = env === process.env ? dockerBinary() : findDocker(env);
  return {
    run: runCommand,
    fetchImpl: fetch,
    remoteUrl: (repo) => `https://github.com/${repo}.git`,
    sandbox: (spec, worktree, mavenCache) => createTestSandbox(spec, worktree, requireDocker(binary), mavenCache),
    prefetchSandbox: (spec, scratch, cacheDir) => createPrefetchSandbox(spec, scratch, cacheDir, requireDocker(binary)),
    prefetchCheckSandbox: (spec, scratch, cacheDir) => createPrefetchCheckSandbox(spec, scratch, cacheDir, requireDocker(binary)),
    dockerBinary: binary,
    tirion: runTirion,
    gitleaks: (mirror, base, head) => runGitleaks(mirror, base, head),
    sonarMcp: withSonarMcp,
    ...("path" in binary ? { docker: dockerRunner(binary.path) } : {}),
    detective: (model, apiKey) => createProviderFromModel(model, { apiKey, nativeStructuredOutput: true }),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    ...(image === undefined ? {} : { sonarMcpImage: image }),
    ...(settings === undefined ? {} : { tirionSettingsPath: settings }),
    ...(mcp === undefined ? {} : { tirionMcpConfig: mcp }),
  };
}

export interface LiveCaseDeps {
  readonly paths: Paths;
  readonly config: Config;
  readonly journal: OmegaDurableTaskJournalStore;
  readonly log: NightLog;
  readonly adapters: LiveAdapters;
  readonly env: Env;
  readonly drain?: AbortSignal;
  readonly announce?: (line: string) => void;
  /** The worker's fair queue: a repo hunt's confirmed bugs become repo_bug cases on it. */
  readonly enqueue?: (candidates: readonly CaseCandidate[]) => { readonly enqueued: number; readonly deduped: number };
}

type Repo = WorkspaceConfig["repos"][number];

interface Ready {
  readonly ws: WorkspaceConfig;
  readonly repo: Repo;
  readonly githubToken: string;
  readonly modelKey: string;
  readonly model: string;
  readonly sandboxSpec: SandboxSpec;
  readonly testCommand: string;
}

export async function runLiveCase(payload: CasePayload, deps: LiveCaseDeps): Promise<CaseOutcome> {
  const checked = await blockers(payload, deps);
  if (typeof checked === "string") {
    return park(payload, deps, checked);
  }
  try {
    const built = await buildLiveCase(payload, deps, checked);
    return await runCase(payload, {
      paths: deps.paths, journal: deps.journal, log: deps.log, github: built.github, ports: built.ports,
      detective: built.detective, policy: built.policy, sonarGate: checked.repo.sonar?.gate ?? "required",
      ...(deps.drain === undefined ? {} : { drain: deps.drain }),
      ...(deps.announce === undefined ? {} : { announce: deps.announce }),
    });
  } catch (error) {
    deps.log.write({ caseId: payload.caseId, agent: "worker", event: "case.live_failed", detail: errorText(error) });
    return { status: "failed", error: errorText(error) };
  }
}

function park(payload: CasePayload, deps: LiveCaseDeps, reason: string): CaseOutcome {
  deps.log.write({ caseId: payload.caseId, agent: "Watchman", stage: "trigger", event: "case.needs_person", detail: reason });
  deps.log.narrate({
    caseId: payload.caseId, agent: "Watchman", what: `Case ${payload.caseId} needs you`, why: reason, source: { type: "log", ref: "doctor" },
  });
  return { status: "failed", error: reason, retryable: false };
}

/** Every real block, as one plain sentence; or what the case needs to run. Names variables, never values. */
async function blockers(payload: CasePayload, deps: LiveCaseDeps): Promise<Ready | string> {
  const ws = deps.config.workspaces.find((w) => w.id === payload.workspaceId);
  const repo = ws?.repos.find((r) => r.name === payload.repo);
  if (ws === undefined || repo === undefined) {
    return `no repo ${payload.repo} in workspace ${payload.workspaceId} (nightcrawler.yml)`;
  }
  const problems: string[] = [];
  const secret = (key: string): string => {
    const name = ws.secrets[key];
    const value = name === undefined ? undefined : deps.env[name];
    if (value === undefined || value.trim() === "") {
      problems.push(name === undefined ? `workspace ${ws.id} names no secrets.${key}` : `${name} is not set`);
      return "";
    }
    return value;
  };
  const githubToken = secret("githubToken");
  const modelKey = secret("modelKey");
  if (ws.models?.detective === undefined) {
    problems.push(`workspace ${ws.id} sets no models.detective`);
  }
  if (repo.sandbox === undefined || repo.commands === undefined) {
    problems.push(`no sandbox or commands for ${repo.name} in nightcrawler.yml`);
  }
  if (payload.target === undefined) {
    problems.push("the case has no target ref");
  }
  const down = (await toolRows(deps.adapters.run, deps.adapters.dockerBinary)).filter((r) => r.status === "fail").map((r) => r.detail);
  problems.push(...down);
  if (problems.length > 0 || repo.sandbox === undefined || repo.commands === undefined) {
    return problems.join("; ");
  }
  return {
    ws, repo, githubToken, modelKey, model: ws.models?.detective ?? "", testCommand: repo.commands.test,
    sandboxSpec: { image: repo.sandbox.image, cpus: repo.sandbox.cpus, memory: repo.sandbox.memory },
  };
}

const RangeSchema = z.strictObject({
  baseSha: z.string(),
  headSha: z.string(),
  pr: z.strictObject({ number: z.number(), title: z.string(), body: z.string() }).optional(),
});
type Range = z.infer<typeof RangeSchema>;

async function buildLiveCase(payload: CasePayload, deps: LiveCaseDeps, ready: Ready) {
  const { paths, adapters } = deps;
  const { ws, repo, githubToken } = ready;
  const remote = adapters.remoteUrl(repo.github);
  const worktree = paths.work(ws.id, payload.caseId);
  const caseDir = paths.caseDir(ws.id, payload.caseId);
  const mirror = paths.mirror(ws.id, repo.name);
  const github = new LiveGithub({
    repo: repo.github, token: githubToken, fetchImpl: adapters.fetchImpl, sleep: adapters.sleep,
    uploadObjects: (branch, sha) => pushCommit(worktree, remote, branch, sha, githubToken),
  });
  await syncMirror(mirror, remote, githubToken);
  const range = await caseRange(payload, { mirror, remote, caseDir, github, token: githubToken });
  await logCommitMeta(deps.log, payload.caseId, mirror, range);
  await ensureWorktree(mirror, worktree, range.headSha);
  const screenInput = await liveScreenInput({ mirror, repo: repo.github, baseSha: range.baseSha, headSha: range.headSha, github, ...(range.pr === undefined ? {} : { pr: range.pr }) });
  const contributors = z.array(z.object({ login: z.string() })).safeParse(await github.getJson(`/repos/${repo.github}/contributors?per_page=100`));
  const sonarToken = ws.secrets["sonarToken"] === undefined ? undefined : deps.env[ws.secrets["sonarToken"]];
  const ports = livePorts({
    worktree, caseDir, baseSha: range.headSha, screenInput,
    sentinelContext: {
      maintainers: ws.members.map((m) => ({ login: m.github })),
      knownAuthors: contributors.success ? contributors.data.map((c) => c.login) : [],
      requireSignedCommits: false, dependencyCooldownHours: DEPENDENCY_COOLDOWN_HOURS, now: new Date(),
    },
    sentinel: liveSentinelPorts({
      reachable: mirrorReachability(mirror, repo.github),
      gitleaks: (base, head) => adapters.gitleaks(mirror, base, head),
      fetchImpl: adapters.fetchImpl,
    }),
    sandboxSpec: ready.sandboxSpec, testCommand: ready.testCommand, sandbox: adapters.sandbox, tirion: adapters.tirion,
    ...(adapters.docker === undefined ? {} : { docker: adapters.docker }),
    ...(adapters.prefetchSandbox === undefined ? {} : { prefetchSandbox: adapters.prefetchSandbox }),
    ...(adapters.prefetchCheckSandbox === undefined ? {} : { prefetchCheckSandbox: adapters.prefetchCheckSandbox }),
    mavenCacheRoot: paths.mavenCache(ws.id, repo.name), mavenScratchRoot: paths.mavenScratch(ws.id, repo.name),
    tirionOptions: tirionOptionsOf(paths, ws, adapters),
    ...sonarOf(repo, sonarToken, adapters, payload),
    fetchImpl: adapters.fetchImpl, sleep: adapters.sleep,
    recallLessons: (query) => recallLessons(openLessonStore(paths, ws.id, repo.name), query),
    commitMessage: `fix: ${payload.title} (NightCrawler case ${payload.caseId})`,
  });
  const extra = huntWitnessPorts({
    payload, paths, log: deps.log, ws, repo, worktree, caseDir, mirror, headSha: range.headSha, sandboxSpec: ready.sandboxSpec,
    testCommand: ready.testCommand, sandbox: adapters.sandbox, tirion: adapters.tirion, tirionOptions: tirionOptionsOf(paths, ws, adapters),
    policy: guardPolicy(repo), fetchImpl: adapters.fetchImpl, ...(sonarToken === undefined ? {} : { sonarToken }),
    recall: ports.recallLessons ?? (async () => []), ...(adapters.docker === undefined ? {} : { docker: adapters.docker }),
  });
  const enqueue = deps.enqueue === undefined ? {} : { enqueue: deps.enqueue };
  return { github, ports: { ...ports, ...extra, ...enqueue }, detective: adapters.detective(ready.model, ready.modelKey), policy: guardPolicy(repo) };
}

/** The commit the case is about, for the case page's meta line (its subject is shown as text, never followed). */
async function logCommitMeta(log: NightLog, caseId: string, mirror: string, range: Range): Promise<void> {
  const subject = await git(mirror, ["log", "-1", "--format=%s", range.headSha]).then((s) => s.trim().slice(0, 300), () => undefined);
  log.write({
    caseId, agent: "worker", event: CASE_META_EVENT,
    detail: metaDetail({ sha: range.headSha, ...(subject === undefined || subject === "" ? {} : { subject }), ...(range.pr === undefined ? {} : { pullRequest: range.pr.number }) }),
  });
}

/** The repo's SonarQube settings for the live ports, when it has a project and a token. */
function sonarOf(repo: Repo, token: string | undefined, adapters: LiveAdapters, payload: CasePayload): Pick<LivePortsInput, "sonar" | "sonarIssueKey"> {
  if (repo.sonar === undefined || token === undefined || token === "") {
    return {};
  }
  return {
    ...(payload.kind === "sonar_issue" ? { sonarIssueKey: signatureFor(payload.kind, payload.signature ?? {}) } : {}),
    sonar: {
      token, organization: repo.sonar.organization, projectKey: repo.sonar.projectKey, mcp: adapters.sonarMcp,
      ...(adapters.sonarMcpImage === undefined ? {} : { mcpImage: adapters.sonarMcpImage }),
      ...("path" in adapters.dockerBinary ? { docker: adapters.dockerBinary.path } : {}),
    },
  };
}

function tirionOptionsOf(paths: Paths, ws: WorkspaceConfig, adapters: LiveAdapters): Omit<FixerRunOptions, "worktree" | "caseDir" | "task"> {
  return {
    sessionsFile: paths.subagentSessions(ws.id),
    // Only these two secrets: the model key and the read-only token of the SonarQube MCP Server (skipped when unset).
    secretEnv: [...(ws.secrets["modelKey"] === undefined ? [] : [ws.secrets["modelKey"]]), "SONARQUBE_TOKEN"],
    ...(adapters.tirionSettingsPath === undefined ? {} : { settingsPath: adapters.tirionSettingsPath }),
    ...(adapters.tirionMcpConfig === undefined ? {} : { mcpConfigFile: adapters.tirionMcpConfig }),
  };
}

/**
 * The commit range the case is about, resolved once and kept in the case folder, so a resumed case works on
 * the same commits even if the target moved meanwhile.
 */
async function caseRange(
  payload: CasePayload,
  io: { mirror: string; remote: string; caseDir: string; github: LiveGithub; token: string },
): Promise<Range> {
  const file = path.join(io.caseDir, "live-range.json");
  if (existsSync(file)) {
    return RangeSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  }
  const target = payload.target ?? { ref: "main" };
  let pr: Range["pr"];
  let baseRef = (await io.github.repoInfo()).defaultBranch;
  if (target.prNumber !== undefined) {
    await fetchPullHead(io.mirror, io.remote, target.prNumber, io.token);
    const pull = z.object({ title: z.string(), body: z.string().nullable(), base: z.object({ ref: z.string() }) })
      .parse(await io.github.getJson(`/repos/${io.github.repoName}/pulls/${target.prNumber}`));
    pr = { number: target.prNumber, title: pull.title, body: pull.body ?? "" };
    baseRef = pull.base.ref;
  }
  const ref = target.ref === DEFAULT_BRANCH_REF ? baseRef : target.ref;
  const headSha = target.sha ?? (await revParse(io.mirror, `refs/heads/${ref}`));
  const baseSha = await mergeBase(io.mirror, `refs/heads/${baseRef}`, headSha);
  const range: Range = { baseSha, headSha, ...(pr === undefined ? {} : { pr }) };
  mkdirSync(io.caseDir, { recursive: true });
  writeFileSync(file, `${JSON.stringify(range)}\n`, "utf8");
  return range;
}

function guardPolicy(repo: Repo): GuardPolicy {
  return {
    maxDiffLines: repo.guard?.maxDiffLines ?? DEFAULT_MAX_DIFF_LINES,
    forbiddenPaths: [...new Set([...DEFAULT_FORBIDDEN_PATHS, ...(repo.guard?.forbiddenPaths ?? [])])],
    testPaths: repo.tests?.paths ?? DEFAULT_GUARD_POLICY.testPaths,
  };
}
