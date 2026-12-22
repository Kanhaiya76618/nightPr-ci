import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Sandbox } from "@future-agi/omega-core";
import { z } from "zod";
import { HUNT_PR_MAX_LEADS, HUNT_REPO_MAX_LEADS, SONAR_LEADS_PAGE } from "../constants.js";
import type { GuardPolicy } from "../guard/rules.js";
import { rankLeads, type LeadSearch, type SonarHotspotInput, type SonarIssueInput } from "../hunt/leads.js";
import { writeProofFile } from "../hunt/proof-file.js";
import { proveLead } from "../hunt/prove.js";
import type { NightLog } from "../log/night-log.js";
import type { Lesson } from "../memory/lessons.js";
import { packageRoot, type Paths } from "../paths.js";
import { mavenCacheDir, runTestsWithOutput, type SandboxSpec } from "../reproduce/reproducer.js";
import type { CasePayload } from "../schemas/case.js";
import type { WorkspaceConfig } from "../schemas/config.js";
import type { CasePorts } from "../stages/context.js";
import { commitWorktree, readChangeSet } from "../tools/changeset.js";
import type { FixerRun, FixerRunOptions } from "../tools/tirion.js";
import { sonarCloudClient } from "../verify/sonar-cloud.js";
import { BrowserSlots } from "../witness/slots.js";
import { listJourneys, runWitnessJourney, type DockerRun, type JourneyResult } from "../witness/witness.js";
import { ensureWorktree, git } from "./git.js";

/**
 * The Hunter's and the Witness's live ports. Hunter (`pr_review` cases): leads from SonarQube's analysis of the PR
 * and recalled bug-pattern lessons; each proof is Tirion writing one new test in the case worktree, the guard,
 * one sandbox run, then a hard reset. Witness (repos with `witness:` and journeys): the app built in the
 * no-network sandbox, then Chromium journeys on the failing commit ("before") and on the fix ("after").
 */
type Repo = WorkspaceConfig["repos"][number];

export interface HuntWitnessInput {
  readonly payload: CasePayload;
  readonly paths: Paths;
  readonly log: NightLog;
  readonly ws: WorkspaceConfig;
  readonly repo: Repo;
  readonly worktree: string;
  readonly caseDir: string;
  readonly mirror: string;
  /** The commit the case worktree started at: the code under test, and the Witness's "before". */
  readonly headSha: string;
  readonly sandboxSpec: SandboxSpec;
  readonly testCommand: string;
  readonly sandbox: (spec: SandboxSpec, worktree: string, mavenCache?: string) => Pick<Sandbox, "run">;
  readonly tirion: (options: FixerRunOptions) => Promise<FixerRun>;
  readonly tirionOptions: Omit<FixerRunOptions, "worktree" | "caseDir" | "task">;
  readonly policy: GuardPolicy;
  readonly fetchImpl: typeof fetch;
  readonly sonarToken?: string;
  readonly recall: (query: string) => Promise<readonly Lesson[]>;
  readonly docker?: DockerRun;
}

export function huntWitnessPorts(input: HuntWitnessInput): Pick<CasePorts, "hunt" | "witness" | "writeProof"> {
  const pr = input.payload.target?.prNumber;
  let hunt: CasePorts["hunt"];
  if (input.payload.kind === "pr_review" && pr !== undefined) {
    hunt = huntPort(input, pr);
  } else if (input.payload.kind === "repo_hunt") {
    hunt = huntPort(input, undefined);
  }
  const witness = witnessPort(input);
  // A repo_bug's proof test goes into the case worktree; a file the commit under test already has is never ours.
  const writeProof: CasePorts["writeProof"] = input.payload.kind === "repo_bug"
    ? (proof) => writeProofFile(input.worktree, proof, input.policy, (file) => inCommit(input.worktree, input.headSha, file))
    : undefined;
  return { ...(hunt === undefined ? {} : { hunt }), ...(witness === undefined ? {} : { witness }), ...(writeProof === undefined ? {} : { writeProof }) };
}

/** True when `sha` has a file at `file` (`git cat-file -e`). */
async function inCommit(worktree: string, sha: string, file: string): Promise<boolean> {
  return git(worktree, ["cat-file", "-e", `${sha}:${file}`]).then(() => true, () => false);
}

const IssuesSchema = z.object({ issues: z.array(z.object({ key: z.string(), rule: z.string(), component: z.string(), message: z.string(), type: z.string(), line: z.number().optional() })) });
const HotspotsSchema = z.object({ hotspots: z.array(z.object({ key: z.string(), ruleKey: z.string(), component: z.string(), message: z.string(), line: z.number().optional() })) });

/** Leads from SonarQube (the PR's analysis, or the default branch's when `prNumber` is undefined) and lessons. */
function huntPort(input: HuntWitnessInput, prNumber: number | undefined): NonNullable<CasePorts["hunt"]> {
  return {
    leads: async (): Promise<LeadSearch> => {
      const { none, ...sonar } = await sonarLeads(input, prNumber);
      const lessons = await input.recall(`bug ${input.payload.title}`).catch(() => [] as Lesson[]);
      const max = prNumber === undefined ? HUNT_REPO_MAX_LEADS : HUNT_PR_MAX_LEADS;
      const leads = rankLeads({ projectKey: input.repo.sonar?.projectKey ?? "", ...sonar, lessons, max, policy: input.policy });
      return leads.length > 0 ? { leads } : { leads, none };
    },
    prove: (lead) => proveLead(lead, {
      writeProofTest: async (task) => (await input.tirion({ ...input.tirionOptions, worktree: input.worktree, caseDir: input.caseDir, task })).result,
      readChangeSet: async () => {
        await commitWorktree(input.worktree, `test: NightCrawler proof for ${lead.file}`);
        return readChangeSet(input.worktree, input.headSha);
      },
      runTests: () => runTestsWithOutput(input.sandbox(input.sandboxSpec, input.worktree, cacheOf(input, input.worktree)), input.testCommand),
      readFile: async (file) => {
        const full = path.join(input.worktree, file);
        return existsSync(full) ? readFileSync(full, "utf8") : undefined;
      },
      reset: async () => {
        await git(input.worktree, ["reset", "-q", "--hard", input.headSha]);
        await git(input.worktree, ["clean", "-fdq"]);
      },
    }, input.policy),
  };
}

interface SonarLeads {
  readonly sonarIssues: readonly SonarIssueInput[];
  readonly sonarHotspots: readonly SonarHotspotInput[];
  /** Why there is no lead, if none is left after ranking. */
  readonly none: string;
}

const noSonarLeads = (none: string): SonarLeads => ({ sonarIssues: [], sonarHotspots: [], none });

/** SonarQube's own analysis of the PR (bugs, vulnerabilities, hotspots); none when there is no project or Sonar is down. */
async function sonarLeads(input: HuntWitnessInput, prNumber: number | undefined): Promise<SonarLeads> {
  const project = input.repo.sonar;
  if (project === undefined) {
    return noSonarLeads("no SonarQube project is set for this repo");
  }
  if (input.sonarToken === undefined || input.sonarToken === "") {
    return noSonarLeads("SonarQube is unavailable: no SonarQube token is set for this workspace");
  }
  const client = sonarCloudClient(input.sonarToken, input.fetchImpl);
  const key = encodeURIComponent(project.projectKey);
  const pr = prNumber === undefined ? "" : `&pullRequest=${prNumber}`;
  try {
    const issues = IssuesSchema.parse(await client.get(`/api/issues/search?componentKeys=${key}${pr}&types=BUG,VULNERABILITY&resolved=false&ps=${SONAR_LEADS_PAGE}`));
    const hotspots = HotspotsSchema.safeParse(await client.get(`/api/hotspots/search?projectKey=${key}${pr}`));
    const sonarHotspots = hotspots.success ? hotspots.data.hotspots : [];
    const open = issues.issues.length + sonarHotspots.length;
    const none = open === 0
      ? "SonarQube has no open bug, vulnerability or security hotspot"
      : `SonarQube has ${open} open issue(s), but only in tests or in files the Fixer may not change`;
    return { sonarIssues: issues.issues, sonarHotspots, none };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    input.log.write({ caseId: input.payload.caseId, agent: "Hunter", event: "hunt.sonar_unavailable", detail });
    return noSonarLeads(`SonarQube is unavailable: ${detail}`);
  }
}

function witnessPort(input: HuntWitnessInput): CasePorts["witness"] {
  const config = input.repo.witness;
  const journeysDir = path.join(packageRoot(), "witness", "journeys", input.repo.name);
  const journeys = listJourneys(journeysDir);
  if (config === undefined || input.docker === undefined || journeys.length === 0) {
    return undefined;
  }
  const docker = input.docker;
  const baseWorktree = `${input.worktree}-base`;
  return {
    journeys,
    baseSha: input.headSha,
    run: async (label, journey) => {
      const worktree = label === "before" ? baseWorktree : input.worktree;
      if (label === "before") {
        await ensureWorktree(input.mirror, baseWorktree, input.headSha);
      }
      const built = await buildOnce(input, worktree, config.build);
      if (built !== undefined) {
        return failedJourney(label, journey, built);
      }
      const slots = new BrowserSlots({ file: input.paths.browserSlots });
      try {
        return await runWitnessJourney({
          paths: input.paths, log: input.log, docker, slots, workspaceId: input.ws.id, weight: input.ws.weight, caseId: input.payload.caseId,
          label, worktree, journey, journeysDir, config,
          runnerDir: path.join(packageRoot(), "dist"), playwrightDir: path.join(packageRoot(), "node_modules", "playwright-core"),
        });
      } finally {
        slots.close();
      }
    },
  };
}

/** The repo's shared Maven cache for this worktree's poms, when the prefetch filled it. */
function cacheOf(input: HuntWitnessInput, worktree: string): string | undefined {
  return mavenCacheDir(input.paths.mavenCache(input.ws.id, input.repo.name), worktree);
}

/** Build the app once per commit in the no-network sandbox; returns a reason when the build failed. */
async function buildOnce(input: HuntWitnessInput, worktree: string, command: string | undefined): Promise<string | undefined> {
  if (command === undefined) {
    return undefined;
  }
  const sha = (await git(worktree, ["rev-parse", "HEAD"])).trim();
  const marker = path.join(input.caseDir, `witness-built-${sha}`);
  if (existsSync(marker)) {
    return undefined;
  }
  const result = await input.sandbox(input.sandboxSpec, worktree, cacheOf(input, worktree)).run({ command: "sh", args: ["-c", command] });
  if (result.exitCode !== 0) {
    return `the app build failed (exit ${result.exitCode}): ${`${result.stdout}\n${result.stderr}`.trim().slice(-500)}`;
  }
  mkdirSync(input.caseDir, { recursive: true });
  writeFileSync(marker, `${new Date().toISOString()}\n`, "utf8");
  return undefined;
}

function failedJourney(label: "before" | "after", journey: string, error: string): JourneyResult {
  const rel = (suffix: string): string => `${label}/${journey}${suffix}`;
  return { journey, label, passed: false, error, screenshot: rel(".png"), video: rel(".webm"), trace: rel("-trace.zip"), frames: 0 };
}
