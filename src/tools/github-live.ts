import { checkBranch } from "../guard/rules.js";
import {
  GITHUB_MAX_ATTEMPTS,
  GITHUB_RATE_LIMIT_MAX_WAIT_MS,
  GITHUB_RETRY_BASE_MS,
  GITHUB_TIMEOUT_MS,
} from "../constants.js";
import { findingMarkersIn } from "../hunt/finding.js";
import { findMarker, INTEGRATION_BRANCH, ReviewInputSchema, type GithubPort, type ReviewInput } from "./github-port.js";

/**
 * The live GitHub client: GithubPort over the REST API with `fetch` (no dependency). Every write refuses any
 * branch or base outside `nightcrawler/*` and night-integration, and the target's default branch, before it is
 * sent. GETs and rate-limited writes are retried with backoff; a write that failed with 5xx is re-checked
 * before it is retried, so a write that landed is never sent twice. The token only ever goes in a header.
 */
export class GithubRefusal extends Error {
  constructor(message: string) {
    super(`GitHub call refused: ${message}`);
    this.name = "GithubRefusal";
  }
}

/** A case-source read hit GitHub's rate limit; nothing is sent again before `untilMs`. */
export class GithubRateLimited extends Error {
  constructor(readonly untilMs: number) {
    super(`GitHub rate limit: next request after ${new Date(untilMs).toISOString()}`);
    this.name = "GithubRateLimited";
  }
}

/** The token may not read this (HTTP 403 that is not a rate limit): usually a missing permission. */
export class GithubForbidden extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GithubForbidden";
  }
}

/** Answers a case-source read treats as "nothing there": no such branch (422) or resource (404). */
const MISSING_STATUSES: readonly number[] = [404, 422];

export interface LiveGithubOptions {
  /** `owner/repo` */
  readonly repo: string;
  readonly token: string;
  readonly apiBase?: string;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  /** A git transport that uploads the commit's objects (and normally sets the branch) before the ref call. */
  readonly uploadObjects?: (branch: string, sha: string) => Promise<void>;
  readonly now?: () => number;
}

/** The only review event this client can send. */
const REVIEW_EVENT = "COMMENT" as const;
const CASE_PREFIX = "nightcrawler/";

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

type Json = Record<string, unknown>;

export class LiveGithub implements GithubPort {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly etags = new Map<string, { etag: string; body: unknown }>();
  private readonly now: () => number;
  /** Set when an answer said the rate limit is used up (`x-ratelimit-remaining: 0`). */
  private rateLimitedUntil = 0;

  constructor(private readonly options: LiveGithubOptions) {
    this.base = options.apiBase ?? "https://api.github.com";
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
  }

  /** `owner/repo` */
  get repoName(): string {
    return this.options.repo;
  }

  private get repoPath(): string {
    return `/repos/${this.options.repo}`;
  }

  // ---- reads (check-before-act) ----

  /** The repo as the token sees it: default branch and permissions (also used by `doctor`). */
  async repoInfo(): Promise<{ defaultBranch: string; admin: boolean }> {
    const body = (await this.get(this.repoPath)) as Json;
    const permissions = (body["permissions"] ?? {}) as Json;
    return { defaultBranch: String(body["default_branch"] ?? ""), admin: permissions["admin"] === true };
  }

  /** What the token may do on the target (`doctor`): readable, admin, and a classic token's OAuth scopes. */
  async repoAccess(): Promise<{ status: number; defaultBranch: string; admin: boolean; scopes: readonly string[] }> {
    const answer = await this.send("GET", this.repoPath);
    const body = (answer.body ?? {}) as Json;
    const permissions = (body["permissions"] ?? {}) as Json;
    const scopes = (answer.headers?.get("x-oauth-scopes") ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "");
    return { status: answer.status, defaultBranch: String(body["default_branch"] ?? ""), admin: permissions["admin"] === true, scopes };
  }

  /**
   * Does the token itself hold the repo's "Administration" permission? `actions/permissions` answers only with
   * it. For a fine-grained token this is the token's own access; the repo's `permissions.admin` shows the
   * owner's role instead.
   */
  async tokenHasAdministration(): Promise<boolean> {
    return (await this.send("GET", `${this.repoPath}/actions/permissions`)).status === 200;
  }

  /** The HTTP status of the two reads the Watchman's CI source makes (`doctor`): Actions runs and commit statuses. */
  async ciAccess(ref: string): Promise<{ actions: number; statuses: number }> {
    const actions = await this.send("GET", `${this.repoPath}/actions/runs?branch=${INTEGRATION_BRANCH}&per_page=1`);
    const statuses = await this.send("GET", `${this.repoPath}/commits/${refPath(ref)}/status`);
    return { actions: actions.status, statuses: statuses.status };
  }

  /**
   * A read-only, ETag-cached GET for the case sources: undefined when GitHub has nothing there (404, 422). A rate
   * limit throws GithubRateLimited with its reset time instead of sleeping, and nothing is sent before it.
   */
  async getJson(apiPath: string): Promise<unknown> {
    if (this.now() < this.rateLimitedUntil) {
      throw new GithubRateLimited(this.rateLimitedUntil);
    }
    return this.get(apiPath, MISSING_STATUSES, false);
  }

  async findOpenPrByHead(head: string): Promise<number | undefined> {
    const owner = this.options.repo.split("/")[0] ?? "";
    const q = new URLSearchParams({ state: "open", head: `${owner}:${head}`, per_page: "100" });
    const pulls = (await this.get(`${this.repoPath}/pulls?${q.toString()}`)) as Json[];
    const match = pulls.find((p) => ((p["head"] ?? {}) as Json)["ref"] === head);
    return match === undefined ? undefined : Number(match["number"]);
  }

  async remoteBranchSha(branch: string): Promise<string | undefined> {
    const body = (await this.get(`${this.repoPath}/git/ref/heads/${refPath(branch)}`, [404])) as Json | undefined;
    const object = (body?.["object"] ?? {}) as Json;
    return typeof object["sha"] === "string" ? object["sha"] : undefined;
  }

  async hasComment(issueNumber: number, marker: string): Promise<boolean> {
    const list = (await this.get(`${this.repoPath}/issues/${issueNo(issueNumber)}/comments?per_page=100`)) as Json[];
    return list.some((c) => String(c["body"] ?? "").includes(marker));
  }

  async hasLabel(issueNumber: number, label: string): Promise<boolean> {
    const list = (await this.get(`${this.repoPath}/issues/${issueNo(issueNumber)}/labels`)) as Json[];
    return list.some((l) => l["name"] === label);
  }

  async findIssueByMarker(marker: string): Promise<number | undefined> {
    const list = (await this.get(`${this.repoPath}/issues?state=all&per_page=100`)) as Json[];
    const match = list.find((i) => String(i["body"] ?? "").includes(marker));
    return match === undefined ? undefined : Number(match["number"]);
  }

  async reviewMarkers(prNumber: number): Promise<readonly string[]> {
    const n = issueNo(prNumber);
    const reviews = (await this.get(`${this.repoPath}/pulls/${n}/reviews?per_page=100`)) as Json[];
    const comments = (await this.get(`${this.repoPath}/pulls/${n}/comments?per_page=100`)) as Json[];
    return [...reviews, ...comments].flatMap((r) => findingMarkersIn(String(r["body"] ?? "")));
  }

  async hasReview(prNumber: number, headSha: string, marker: string): Promise<boolean> {
    const list = (await this.get(`${this.repoPath}/pulls/${issueNo(prNumber)}/reviews?per_page=100`)) as Json[];
    return list.some((r) => r["commit_id"] === headSha && String(r["body"] ?? "").includes(marker));
  }

  async isAncestor(sha: string, branch: string): Promise<boolean> {
    const body = (await this.get(`${this.repoPath}/compare/${sha}...${refPath(branch)}`, [404])) as Json | undefined;
    return body?.["status"] === "ahead" || body?.["status"] === "identical";
  }

  // ---- writes ----

  async push(branch: string, sha: string): Promise<void> {
    caseBranchOnly(branch, "push");
    await this.notDefault(branch);
    if (this.options.uploadObjects !== undefined) {
      await this.options.uploadObjects(branch, sha);
    }
    const current = await this.remoteBranchSha(branch);
    if (current === sha) {
      return;
    }
    const done = async (): Promise<boolean> => (await this.remoteBranchSha(branch)) === sha;
    if (current === undefined) {
      await this.write("POST", `${this.repoPath}/git/refs`, { ref: `refs/heads/${branch}`, sha }, done);
      return;
    }
    await this.write("PATCH", `${this.repoPath}/git/refs/heads/${refPath(branch)}`, { sha, force: false }, done);
  }

  async openDraftPR(input: { head: string; base: string; title: string; body: string }): Promise<number> {
    if (checkBranch(input.head) !== undefined || !input.head.startsWith(CASE_PREFIX)) {
      throw new GithubRefusal(`draft PR head ${input.head} must be a nightcrawler/* branch`);
    }
    if (input.base !== INTEGRATION_BRANCH) {
      throw new GithubRefusal(`draft PR base ${input.base} must be ${INTEGRATION_BRANCH}`);
    }
    await this.notDefault(input.base);
    await this.notDefault(input.head);
    const body = { title: input.title, head: input.head, base: INTEGRATION_BRANCH, body: input.body, draft: true };
    let number: number | undefined;
    const answer = await this.write("POST", `${this.repoPath}/pulls`, body, async () => {
      number = await this.findOpenPrByHead(input.head);
      return number !== undefined;
    });
    return answer === undefined ? (number ?? 0) : Number((answer as Json)["number"]);
  }

  async prBody(prNumber: number): Promise<string | undefined> {
    const pull = (await this.get(`${this.repoPath}/pulls/${issueNo(prNumber)}`)) as Json;
    return typeof pull["body"] === "string" ? pull["body"] : undefined;
  }

  async updatePrBody(prNumber: number, body: string): Promise<void> {
    const n = issueNo(prNumber);
    const pull = (await this.get(`${this.repoPath}/pulls/${n}`)) as Json;
    const head = String(((pull["head"] ?? {}) as Json)["ref"] ?? "");
    const base = String(((pull["base"] ?? {}) as Json)["ref"] ?? "");
    if (base !== INTEGRATION_BRANCH || checkBranch(head) !== undefined || !head.startsWith(CASE_PREFIX)) {
      throw new GithubRefusal(`PR #${n} (${head} into ${base}) is not a case PR; its body is not ours to change`);
    }
    await this.write("PATCH", `${this.repoPath}/pulls/${n}`, { body }, async () => (await this.prBody(n)) === body);
  }

  async comment(issueNumber: number, body: string): Promise<void> {
    const n = issueNo(issueNumber);
    await this.write("POST", `${this.repoPath}/issues/${n}/comments`, { body }, this.markerCheck(body, (m) => this.hasComment(n, m)));
  }

  async addLabel(issueNumber: number, label: string): Promise<void> {
    const n = issueNo(issueNumber);
    await this.write("POST", `${this.repoPath}/issues/${n}/labels`, { labels: [label] }, () => this.hasLabel(n, label));
  }

  async openIssue(input: { title: string; body: string }): Promise<number> {
    let number: number | undefined;
    const answer = await this.write("POST", `${this.repoPath}/issues`, { title: input.title, body: input.body },
      this.markerCheck(input.body, async (m) => {
        number = await this.findIssueByMarker(m);
        return number !== undefined;
      }));
    return answer === undefined ? (number ?? 0) : Number((answer as Json)["number"]);
  }

  async postReview(input: ReviewInput): Promise<void> {
    if ((input.event as string) !== REVIEW_EVENT) {
      throw new GithubRefusal(`review event ${String(input.event)}: only ${REVIEW_EVENT} exists`);
    }
    const valid = ReviewInputSchema.safeParse(input);
    if (!valid.success) {
      throw new GithubRefusal("the review does not match the review schema");
    }
    const n = issueNo(input.prNumber);
    const comments = valid.data.comments.map((c) => ({ path: c.path, line: c.line, side: c.side ?? "RIGHT", body: c.body }));
    const body = { commit_id: input.headSha, body: input.body, event: REVIEW_EVENT, comments };
    await this.write("POST", `${this.repoPath}/pulls/${n}/reviews`, body,
      this.markerCheck(input.body, (m) => this.hasReview(n, input.headSha, m)));
  }

  async mergeIntoNightIntegration(prNumber: number, headSha: string): Promise<void> {
    const n = issueNo(prNumber);
    const pull = (await this.get(`${this.repoPath}/pulls/${n}`)) as Json;
    const head = (pull["head"] ?? {}) as Json;
    const base = String(((pull["base"] ?? {}) as Json)["ref"] ?? "");
    if (base !== INTEGRATION_BRANCH) {
      throw new GithubRefusal(`PR #${n} targets ${base}; merges go to ${INTEGRATION_BRANCH} only`);
    }
    if (checkBranch(String(head["ref"])) !== undefined || !String(head["ref"]).startsWith(CASE_PREFIX)) {
      throw new GithubRefusal(`PR #${n} head ${String(head["ref"])} is not a nightcrawler/* branch`);
    }
    if (head["sha"] !== headSha) {
      throw new GithubRefusal(`PR #${n} head SHA moved since it was verified`);
    }
    await this.notDefault(INTEGRATION_BRANCH);
    if (pull["draft"] === true) {
      await this.markReady(String(pull["node_id"]));
    }
    await this.write("PUT", `${this.repoPath}/pulls/${n}/merge`, { sha: headSha, merge_method: "merge" },
      () => this.isAncestor(headSha, INTEGRATION_BRANCH));
  }

  // ---- helpers ----

  private async markReady(nodeId: string): Promise<void> {
    const query = "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }";
    await this.write("POST", "/graphql", { query, variables: { id: nodeId } }, async () => false);
  }

  private async notDefault(branch: string): Promise<void> {
    const { defaultBranch } = await this.repoInfo();
    if (defaultBranch === "" || defaultBranch === branch) {
      throw new GithubRefusal(`${branch} is the target's default branch`);
    }
  }

  /** Re-check by the hidden marker; a body without one can't be checked, so its write is never retried. */
  private markerCheck(body: string, check: (marker: string) => Promise<boolean>): (() => Promise<boolean>) | undefined {
    const m = findMarker(body);
    return m === undefined ? undefined : () => check(m);
  }

  private async get(path: string, missing: readonly number[] = [], waitOnRateLimit = true): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      const answer = await this.send("GET", path);
      if (missing.includes(answer.status)) {
        return undefined;
      }
      if (succeeded(answer.status)) {
        return answer.body;
      }
      const until = rateLimitUntil(answer, this.now());
      if (until !== undefined && !waitOnRateLimit) {
        this.rateLimitedUntil = Math.max(this.rateLimitedUntil, until);
        throw new GithubRateLimited(until);
      }
      const wait = this.retryWait(answer, attempt, true);
      if (wait === undefined) {
        throw failure("GET", path, answer.status);
      }
      await this.sleep(wait);
    }
  }

  /**
   * Send a write. Rate-limited answers are retried (nothing landed); a 5xx or a lost connection runs `landed`
   * first and stops if the write is already there. Returns the answer body, or undefined when `landed` said so.
   */
  private async write(method: string, path: string, body: Json, landed?: () => Promise<boolean>): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      const answer = await this.send(method, path, body);
      if (succeeded(answer.status)) {
        return answer.body;
      }
      const wait = this.retryWait(answer, attempt, landed !== undefined);
      if (wait === undefined) {
        throw failure(method, path, answer.status);
      }
      if (serverOrNetworkError(answer.status) && landed !== undefined && (await landed())) {
        return undefined;
      }
      await this.sleep(wait);
    }
  }

  /** How long to wait before another attempt, or undefined to give up. */
  private retryWait(answer: Answer, attempt: number, serverErrorsRetryable: boolean): number | undefined {
    if (attempt >= GITHUB_MAX_ATTEMPTS) {
      return undefined;
    }
    const now = this.now();
    const until = rateLimitUntil(answer, now);
    if (until !== undefined) {
      return Math.min(Math.max(until - now, GITHUB_RETRY_BASE_MS), GITHUB_RATE_LIMIT_MAX_WAIT_MS);
    }
    const serverError = serverOrNetworkError(answer.status);
    return serverError && serverErrorsRetryable ? GITHUB_RETRY_BASE_MS * 2 ** (attempt - 1) : undefined;
  }

  private async send(method: string, path: string, body?: Json): Promise<Answer & { headers?: Headers }> {
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${this.options.token}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "nightcrawler",
    };
    const cached = method === "GET" ? this.etags.get(path) : undefined;
    if (cached !== undefined) {
      headers["if-none-match"] = cached.etag;
    }
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.base}${path}`, {
        method, headers, signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      return { status: 0, body: undefined };
    }
    if (response.status === 304 && cached !== undefined) {
      return { status: 200, body: cached.body };
    }
    const text = await response.text();
    const parsed: unknown = text.length > 0 ? safeJson(text) : undefined;
    if (response.headers.get("x-ratelimit-remaining") === "0") {
      const reset = Number(response.headers.get("x-ratelimit-reset") ?? Number.NaN);
      if (!Number.isNaN(reset)) {
        this.rateLimitedUntil = Math.max(this.rateLimitedUntil, reset * 1_000);
      }
    }
    const etag = response.headers.get("etag");
    if (method === "GET" && response.status === 200 && etag !== null) {
      this.etags.set(path, { etag, body: parsed });
    }
    return { status: response.status, body: parsed, headers: response.headers };
  }
}

/** `send` answers status 0 when the connection failed or timed out: that is never a success. */
function succeeded(status: number): boolean {
  return status >= 200 && status < 300;
}

function serverOrNetworkError(status: number): boolean {
  return status >= 500 || status === 0;
}

/** When a secondary or primary rate limit lifts (retry-after, else the reset time). Undefined when not a rate limit. */
function rateLimitUntil(answer: Answer & { headers?: Headers }, now: number): number | undefined {
  const message = String(((answer.body ?? {}) as Json)["message"] ?? "").toLowerCase();
  const headers = answer.headers;
  const retryAfter = Number(headers?.get("retry-after") ?? Number.NaN);
  const remaining = headers?.get("x-ratelimit-remaining");
  const limited = answer.status === 429 || (answer.status === 403 && (message.includes("rate limit") || !Number.isNaN(retryAfter) || remaining === "0"));
  if (!limited) {
    return undefined;
  }
  if (!Number.isNaN(retryAfter)) {
    return now + retryAfter * 1_000;
  }
  const reset = Number(headers?.get("x-ratelimit-reset") ?? Number.NaN);
  return Number.isNaN(reset) ? now + GITHUB_RATE_LIMIT_MAX_WAIT_MS : Math.max(reset * 1_000, now + GITHUB_RETRY_BASE_MS);
}

function failure(method: string, path: string, status: number): Error {
  const where = path.split("?")[0] ?? path;
  if (status === 403) {
    return new GithubForbidden(`GitHub ${method} ${where} answered HTTP 403`);
  }
  return new Error(status === 0 ? `GitHub ${method} ${where} could not be reached` : `GitHub ${method} ${where} answered HTTP ${status}`);
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { message: "non-JSON answer" };
  }
}

function caseBranchOnly(branch: string, action: string): void {
  if (checkBranch(branch) !== undefined || !branch.startsWith(CASE_PREFIX)) {
    throw new GithubRefusal(`${action} to ${branch}: only nightcrawler/* branches take pushes`);
  }
}

function issueNo(n: number): number {
  if (!Number.isInteger(n) || n <= 0) {
    throw new GithubRefusal(`issue or PR number ${n} is not a positive integer`);
  }
  return n;
}

function refPath(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}
