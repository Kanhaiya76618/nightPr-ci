import { execFile } from "node:child_process";
import { DOCTOR_COMMAND_TIMEOUT_MS } from "../constants.js";
import type { DockerBinary } from "../config/docker.js";
import { checkSecrets } from "../config/secrets.js";
import { tirionRuntime, type TirionRuntime } from "../config/tirion-runtime.js";
import { ACTIONS_READ, STATUSES_READ } from "../schedule/ci-checks.js";
import type { Config, WorkspaceConfig } from "../schemas/config.js";
import { OSV_QUERYBATCH_URL } from "../sentinel/adapters.js";
import { LiveGithub } from "../tools/github-live.js";
import { sonarCloudClient } from "../verify/sonar-cloud.js";

/**
 * `nightcrawler doctor`: can each live adapter be reached? Docker running, tirion, git and gitleaks on PATH, tirion with
 * the Fixer's environment, every secret set, OSV up, and per repo: the GitHub token reads the target, its Actions runs and commit
 * statuses, with no admin right and no workflow scope, and the SonarQube token is valid. Details name variables, never values.
 */
export type DoctorStatus = "ok" | "fail";

export interface DoctorRow {
  readonly check: string;
  readonly status: DoctorStatus;
  readonly detail: string;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Run a command; true when it exits 0. With `env`, the command gets exactly that environment. */
export type RunCheck = (command: string, args: readonly string[], env?: Readonly<Record<string, string>>) => Promise<boolean>;

export interface DoctorDeps {
  readonly config: Config;
  readonly env: Env;
  readonly run: RunCheck;
  readonly fetchImpl: typeof fetch;
  /** The docker binary resolved at start-up (never looked up on PATH). */
  readonly docker: DockerBinary;
}

const TOOLS: readonly { check: string; command: string; args: readonly string[]; fix: string }[] = [
  { check: "tirion", command: "tirion", args: ["--version"], fix: "tirion is not on PATH" },
  { check: "git", command: "git", args: ["--version"], fix: "git is not on PATH" },
  { check: "gitleaks", command: "gitleaks", args: ["version"], fix: "gitleaks is not on PATH" },
];

/** Scopes a classic token must not carry: the crew never edits workflows or administers the repo. */
const FORBIDDEN_SCOPES = ["workflow", "admin:", "delete_repo"];
const FINE_GRAINED_PREFIX = "github_pat_";

const ok = (check: string, detail: string): DoctorRow => ({ check, status: "ok", detail });
const fail = (check: string, detail: string): DoctorRow => ({ check, status: "fail", detail });

/** The local tools a live case needs (Docker, tirion, git, gitleaks, tirion as the Fixer starts it), one row each. */
export async function toolRows(run: RunCheck, docker: DockerBinary, tirion: TirionRuntime = tirionRuntime()): Promise<DoctorRow[]> {
  const rest = await Promise.all(TOOLS.map(async (t) => ((await run(t.command, t.args)) ? ok(t.check, "reachable") : fail(t.check, t.fix))));
  return [await dockerRow(run, docker), ...rest, await tirionHeadlessRow(run, tirion)];
}

/** `tirion --version` with exactly the Fixer's non-secret environment. It does not log in to a model. */
async function tirionHeadlessRow(run: RunCheck, tirion: TirionRuntime): Promise<DoctorRow> {
  const check = "tirion headless";
  if (!(await run(tirion.command, ["--version"], tirion.env))) {
    return fail(check, `${tirion.command} --version fails with the Fixer's environment (${Object.keys(tirion.env).join(", ")})`);
  }
  const claude = tirion.claude === undefined ? "no claude CLI found, so a Claude plan won't work" : `claude at ${tirion.claude}`;
  return ok(check, `${tirion.command} starts with the Fixer's environment; ${claude}`);
}

/** Docker at its resolved absolute path: missing, not running, or reachable. */
async function dockerRow(run: DoctorDeps["run"], docker: DockerBinary): Promise<DoctorRow> {
  if ("error" in docker) {
    return fail("docker", docker.error);
  }
  return (await run(docker.path, ["info"])) ? ok("docker", `reachable (${docker.path})`) : fail("docker", "Docker is not running");
}

export async function runDoctor(deps: DoctorDeps): Promise<DoctorRow[]> {
  const tools = await toolRows(deps.run, deps.docker);
  const problems = checkSecrets(deps.config, deps.env);
  const secrets = problems.length === 0 ? ok("secrets", "every variable nightcrawler.yml names is set") : fail("secrets", problems.join("; "));
  const repos = await Promise.all(deps.config.workspaces.flatMap((ws) => ws.repos.map((repo) => repoRows(deps, ws, repo))));
  return [...tools, secrets, await osvRow(deps), ...repos.flat()];
}

async function osvRow(deps: DoctorDeps): Promise<DoctorRow> {
  try {
    const res = await deps.fetchImpl(OSV_QUERYBATCH_URL, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ queries: [] }),
      signal: AbortSignal.timeout(DOCTOR_COMMAND_TIMEOUT_MS),
    });
    return res.ok ? ok("osv", "OSV answers") : fail("osv", `OSV answered HTTP ${res.status}`);
  } catch {
    return fail("osv", "OSV could not be reached");
  }
}

type Repo = WorkspaceConfig["repos"][number];

async function repoRows(deps: DoctorDeps, ws: WorkspaceConfig, repo: Repo): Promise<DoctorRow[]> {
  const github = await githubRow(deps, ws, repo);
  return repo.sonar === undefined ? [github] : [github, await sonarRow(deps, ws, repo)];
}

function secretValue(deps: DoctorDeps, ws: WorkspaceConfig, key: string): { name: string; value?: string } {
  const name = ws.secrets[key] ?? `(no secrets.${key} in workspace ${ws.id})`;
  const value = ws.secrets[key] === undefined ? undefined : deps.env[name];
  return value === undefined || value.trim() === "" ? { name } : { name, value };
}

async function githubRow(deps: DoctorDeps, ws: WorkspaceConfig, repo: Repo): Promise<DoctorRow> {
  const check = `github ${ws.id}/${repo.name}`;
  const token = secretValue(deps, ws, "githubToken");
  if (token.value === undefined) {
    return fail(check, `${token.name} is not set`);
  }
  try {
    const gh = new LiveGithub({ repo: repo.github, token: token.value, fetchImpl: deps.fetchImpl, sleep: async () => undefined });
    const access = await gh.repoAccess();
    if (access.status !== 200) {
      return fail(check, `${token.name} cannot read ${repo.github} (HTTP ${access.status})`);
    }
    if (token.value.startsWith(FINE_GRAINED_PREFIX)) {
      // The repo's permissions.admin is the owner's role; judge the token by its own access.
      if (await gh.tokenHasAdministration()) {
        return fail(check, `${token.name} has the Administration permission on ${repo.github}; remove it from the token`);
      }
    } else if (access.admin) {
      return fail(check, `${token.name} has admin on ${repo.github}; use a token without admin`);
    }
    const bad = access.scopes.filter((s) => FORBIDDEN_SCOPES.some((f) => s === f || s.startsWith(f)));
    if (bad.length > 0) {
      return fail(check, `${token.name} carries the ${bad.join(", ")} scope; use a fine-grained token without it`);
    }
    const ciProblem = ciRefusal(token.name, repo.github, await gh.ciAccess(access.defaultBranch));
    return ciProblem === undefined
      ? ok(check, `reads ${repo.github} (default branch ${access.defaultBranch}), its Actions and Commit statuses, no admin`)
      : fail(check, ciProblem);
  } catch {
    return fail(check, `GitHub could not be reached for ${repo.github}`);
  }
}

/** Why the token can't read CI (Actions runs, commit statuses), naming each missing permission; undefined when it can. */
function ciRefusal(tokenName: string, repo: string, access: { readonly actions: number; readonly statuses: number }): string | undefined {
  const reads = [{ permission: ACTIONS_READ, status: access.actions }, { permission: STATUSES_READ, status: access.statuses }];
  const lacking = reads.filter((r) => r.status === 403 || r.status === 404).map((r) => r.permission);
  if (lacking.length > 0) {
    return `${tokenName} cannot read CI on ${repo}; give it ${lacking.join(", ")}`;
  }
  const broken = reads.find((r) => r.status !== 200);
  if (broken === undefined) {
    return undefined;
  }
  return broken.status === 0 ? `GitHub could not be reached for ${repo}` : `GitHub answered HTTP ${broken.status} reading CI on ${repo}; try again`;
}

async function sonarRow(deps: DoctorDeps, ws: WorkspaceConfig, repo: Repo): Promise<DoctorRow> {
  const check = `sonar ${ws.id}/${repo.name}`;
  const token = secretValue(deps, ws, "sonarToken");
  if (token.value === undefined) {
    return fail(check, `${token.name} is not set`);
  }
  try {
    const answer = (await sonarCloudClient(token.value, deps.fetchImpl).get("/api/authentication/validate")) as { valid?: unknown };
    return answer.valid === true ? ok(check, "token valid") : fail(check, `${token.name} is not a valid SonarQube Cloud token`);
  } catch {
    return fail(check, "SonarQube Cloud could not be reached");
  }
}

/** A plain-text table: check, status, detail. */
export function doctorTable(rows: readonly DoctorRow[]): string {
  const all = [{ check: "check", status: "status", detail: "detail" }, ...rows];
  const w1 = Math.max(...all.map((r) => r.check.length));
  const w2 = Math.max(...all.map((r) => r.status.length));
  return all.map((r) => `${r.check.padEnd(w1)}  ${r.status.padEnd(w2)}  ${r.detail}`.trimEnd()).join("\n");
}

/** The real command runner: exit 0 within the timeout, no shell. */
export function runCommand(command: string, args: readonly string[], env?: Readonly<Record<string, string>>): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(command, [...args], { timeout: DOCTOR_COMMAND_TIMEOUT_MS, ...(env === undefined ? {} : { env: { ...env } }) }, (error) => resolve(error === null));
  });
}
