import { z } from "zod";
import { CI_JOBS_PAGE, CI_RUNS_PAGE } from "../constants.js";
import { GithubForbidden } from "../tools/github-live.js";
import { INTEGRATION_BRANCH } from "../tools/github-port.js";
import type { GithubReader } from "./sources.js";

/**
 * Is CI red on night-integration's head? Read from GitHub Actions (`Actions: read`), else from commit statuses
 * (`Commit statuses: read`): a fine-grained token can't have the "Checks" permission the check-runs API needs. An
 * Actions job is a check run (same name, same id), so the names here, and the case fingerprint made from them, are
 * the ones the check-runs API gave. The branch is read first, so a refused CI read (403, or 404 on a branch that
 * exists) never looks like a missing branch.
 */

export const ACTIONS_READ = "Actions: read";
export const STATUSES_READ = "Commit statuses: read";
export const CONTENTS_READ = "Contents: read";
export const PULLS_READ = "Pull requests: read";

interface RefusedRead {
  readonly what: string;
  readonly needs: string;
}

/** GitHub refused every read a source could use: what the token can't read, and the permission each needs. */
export class TokenCannotRead extends Error {
  constructor(...refused: readonly RefusedRead[]) {
    super(`the token can't read ${refused.map((r) => `${r.what} (needs ${r.needs})`).join(" or ")}`);
    this.name = "TokenCannotRead";
  }
}

const ShaSchema = z.string().regex(/^[0-9a-f]{40}$/);
const BranchSchema = z.object({ commit: z.object({ sha: ShaSchema }) });
const RunsSchema = z.object({
  workflow_runs: z.array(z.object({
    id: z.number().int().positive(), workflow_id: z.number().int(), head_sha: ShaSchema,
    status: z.string().nullable(), conclusion: z.string().nullable(),
  })),
});
type Run = z.infer<typeof RunsSchema>["workflow_runs"][number];
const JobsSchema = z.object({
  jobs: z.array(z.object({
    id: z.number().int().positive(), name: z.string(), conclusion: z.string().nullable(), html_url: z.string().url().nullish(),
  })),
});
const StatusSchema = z.object({ statuses: z.array(z.object({ context: z.string(), state: z.string() })) });

const RED = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);
const RED_STATES = new Set(["failure", "error"]);

export interface RedCi {
  readonly sha: string;
  /** Failed job names (or status contexts), sorted and unique: part of the case fingerprint. */
  readonly names: readonly string[];
  /** The first failed job. */
  readonly jobId?: number;
  readonly jobUrl?: string;
}

export type CiState = { readonly status: "red"; readonly red: RedCi } | { readonly status: "not_red" } | { readonly status: "no_branch" };

const uniqueSorted = (names: readonly string[]): string[] => [...new Set(names)].sort((a, b) => a.localeCompare(b));

function stateOf(sha: string, names: readonly string[], job: Pick<RedCi, "jobId" | "jobUrl"> = {}): CiState {
  return names.length === 0 ? { status: "not_red" } : { status: "red", red: { sha, names: uniqueSorted(names), ...job } };
}

/** Undefined when the token may not read it (403), or GitHub says there is nothing there (404). Other failures throw. */
export async function readUnlessRefused(github: GithubReader, apiPath: string): Promise<unknown> {
  try {
    return await github.getJson(apiPath);
  } catch (error) {
    if (error instanceof GithubForbidden) {
      return undefined;
    }
    throw error;
  }
}

function parseAnswer<T>(raw: unknown, apiPath: string, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`GitHub GET ${apiPath.split("?")[0] ?? apiPath} answered in an unexpected shape`);
  }
  return parsed.data;
}

async function readAllowed<T>(github: GithubReader, apiPath: string, schema: z.ZodType<T>): Promise<T | undefined> {
  const raw = await readUnlessRefused(github, apiPath);
  return raw === undefined ? undefined : parseAnswer(raw, apiPath, schema);
}

/** The head of night-integration; undefined when GitHub says there is no such branch (404). */
async function branchHead(github: GithubReader, repo: string): Promise<string | undefined> {
  const apiPath = `/repos/${repo}/branches/${INTEGRATION_BRANCH}`;
  let raw: unknown;
  try {
    raw = await github.getJson(apiPath);
  } catch (error) {
    throw error instanceof GithubForbidden ? new TokenCannotRead({ what: `the ${INTEGRATION_BRANCH} branch`, needs: CONTENTS_READ }) : error;
  }
  return raw === undefined ? undefined : parseAnswer(raw, apiPath, BranchSchema).commit.sha;
}

/** The latest completed run of each workflow, so one workflow's green run never hides another's red one. */
function latestCompleted(runs: readonly Run[]): Run[] {
  const latest = new Map<number, Run>();
  for (const run of runs.filter((r) => r.status === "completed")) {
    const seen = latest.get(run.workflow_id);
    if (seen === undefined || run.id > seen.id) {
      latest.set(run.workflow_id, run);
    }
  }
  return [...latest.values()];
}

async function failedJobs(github: GithubReader, repo: string, runs: readonly Run[]): Promise<z.infer<typeof JobsSchema>["jobs"]> {
  const jobs = await Promise.all(runs.map(async (run) => {
    const answer = await readAllowed(github, `/repos/${repo}/actions/runs/${run.id}/jobs?per_page=${CI_JOBS_PAGE}`, JobsSchema);
    if (answer === undefined) {
      throw new TokenCannotRead({ what: `the jobs of Actions run ${run.id}`, needs: ACTIONS_READ });
    }
    return answer.jobs;
  }));
  return jobs.flat().filter((job) => RED.has(job.conclusion ?? ""));
}

export async function readCi(github: GithubReader, repo: string): Promise<CiState> {
  const sha = await branchHead(github, repo);
  if (sha === undefined) {
    return { status: "no_branch" };
  }
  const actions = await readAllowed(github, `/repos/${repo}/actions/runs?branch=${INTEGRATION_BRANCH}&per_page=${CI_RUNS_PAGE}`, RunsSchema);
  const runs = actions?.workflow_runs.filter((run) => run.head_sha === sha) ?? [];
  if (runs.length > 0) {
    // Actions covers this commit (a run still in progress is waited for, not replaced by the statuses).
    const jobs = await failedJobs(github, repo, latestCompleted(runs).filter((run) => RED.has(run.conclusion ?? "")));
    const first = jobs[0];
    return stateOf(sha, jobs.map((job) => job.name), {
      ...(first === undefined ? {} : { jobId: first.id }),
      ...(first?.html_url?.startsWith("https://github.com/") === true ? { jobUrl: first.html_url } : {}),
    });
  }
  const combined = await readAllowed(github, `/repos/${repo}/commits/${sha}/status`, StatusSchema);
  const statuses = combined?.statuses ?? [];
  const refused: RefusedRead[] = [
    ...(actions === undefined ? [{ what: "GitHub Actions runs", needs: ACTIONS_READ }] : []),
    ...(combined === undefined ? [{ what: "commit statuses", needs: STATUSES_READ }] : []),
  ];
  if (refused.length > 0 && statuses.length === 0) {
    throw new TokenCannotRead(...refused);
  }
  return stateOf(sha, statuses.filter((s) => RED_STATES.has(s.state)).map((s) => s.context));
}
