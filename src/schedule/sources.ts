import type { WorkQueueItem, WorkQueueItemPriority } from "@future-agi/omega-core";
import { z } from "zod";
import { MAX_NEW_CASES_PER_NIGHT, POLL_OPEN_PRS, POLL_SONAR_ISSUES } from "../constants.js";
import type { NightLog } from "../log/night-log.js";
import { caseIdOf, type CaseQueue } from "../queue/case-queue.js";
import type { CaseKind, CasePayload, SignatureFields } from "../schemas/case.js";
import type { WorkspaceConfig } from "../schemas/config.js";
import { caseId, signatureFor } from "../store/fingerprint.js";
import { INTEGRATION_BRANCH } from "../tools/github-port.js";

/**
 * Case sources (SPEC §4): GitHub polling of the target repo (red checks on night-integration, open PRs to
 * review) and new SonarQube issues. Every candidate's case id is its fingerprint, so the same failure seen by
 * the nightly schedule and by the poller is one case. Everything read here is untrusted data: titles are
 * only ever shown, never followed.
 */
export interface CaseCandidate {
  readonly workspaceId: string;
  readonly repo: string;
  readonly kind: CaseKind;
  readonly title: string;
  readonly signature: SignatureFields;
  readonly target: { readonly ref: string; readonly sha?: string; readonly prNumber?: number; readonly ciRunId?: number; readonly ciRunUrl?: string };
  readonly priority: WorkQueueItemPriority;
}

/** A read-only JSON GET (the live client's ETag-cached reader); undefined when there is nothing there. */
export interface GithubReader {
  getJson(apiPath: string): Promise<unknown>;
}

export interface SonarReader {
  get(apiPath: string): Promise<unknown>;
}

type Repo = WorkspaceConfig["repos"][number];

export interface PollInput {
  readonly workspaceId: string;
  readonly repo: Repo;
  readonly github: GithubReader;
  readonly sonar?: SonarReader;
}

const ShaSchema = z.string().regex(/^[0-9a-f]{40}$/);
const CheckRunsSchema = z.object({
  check_runs: z.array(z.object({
    id: z.number().int().positive().optional(), html_url: z.string().url().optional(),
    name: z.string(), conclusion: z.string().nullable(), head_sha: ShaSchema,
  })),
});
const PullsSchema = z.array(z.object({
  number: z.number().int().positive(),
  title: z.string(),
  head: z.object({ ref: z.string(), sha: ShaSchema }),
  base: z.object({ ref: z.string() }),
}));
const SonarIssuesSchema = z.object({
  issues: z.array(z.object({ key: z.string().min(1), rule: z.string(), component: z.string(), message: z.string() })),
});

const RED = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);
const OWN_BRANCH_PREFIX = "nightcrawler/";

/** The case sources of one repo, each polled on its own interval. */
export type SourceId = "checks" | "prs" | "sonar";

export interface SourceResult {
  readonly candidates: CaseCandidate[];
  /** Set when the thing the source reads isn't there (no night-integration branch): a quiet "nothing to do". */
  readonly missing?: string;
}

export function sourcesOf(repo: Repo): SourceId[] {
  return repo.sonar === undefined ? ["checks", "prs"] : ["checks", "prs", "sonar"];
}

export async function pollSource(input: PollInput, source: SourceId): Promise<SourceResult> {
  switch (source) {
    case "checks":
      return redChecks(input);
    case "prs":
      return openPrs(input);
    case "sonar":
      return { candidates: await sonarIssues(input) };
  }
}

/** Everything worth a case on one repo right now. */
export async function pollRepo(input: PollInput): Promise<CaseCandidate[]> {
  const results = await Promise.all(sourcesOf(input.repo).map((s) => pollSource(input, s)));
  return results.flatMap((r) => r.candidates);
}

async function redChecks(input: PollInput): Promise<SourceResult> {
  const raw = await input.github.getJson(`/repos/${input.repo.github}/commits/${INTEGRATION_BRANCH}/check-runs`);
  if (raw === undefined) {
    return { candidates: [], missing: `no ${INTEGRATION_BRANCH} branch on ${input.repo.github}` };
  }
  const parsed = CheckRunsSchema.safeParse(raw);
  if (!parsed.success) {
    return { candidates: [] };
  }
  const red = parsed.data.check_runs.filter((run) => RED.has(run.conclusion ?? ""));
  const sha = red[0]?.head_sha;
  if (sha === undefined) {
    return { candidates: [] };
  }
  const names = [...new Set(red.map((run) => run.name))].sort((a, b) => a.localeCompare(b));
  return { candidates: [{
    ...base(input), kind: "unknown", priority: "high",
    title: `CI red on ${INTEGRATION_BRANCH}: ${names.join(", ")}`,
    signature: { summary: `ci:${INTEGRATION_BRANCH}:${sha}:${names.join(",")}` },
    target: {
      ref: INTEGRATION_BRANCH, sha,
      ...(red[0]?.id === undefined ? {} : { ciRunId: red[0].id }),
      ...(red[0]?.html_url?.startsWith("https://github.com/") === true ? { ciRunUrl: red[0].html_url } : {}),
    },
  }] };
}

async function openPrs(input: PollInput): Promise<SourceResult> {
  const raw = await input.github.getJson(`/repos/${input.repo.github}/pulls?state=open&per_page=${POLL_OPEN_PRS}`);
  if (raw === undefined) {
    return { candidates: [], missing: `pull requests of ${input.repo.github} are not readable` };
  }
  const parsed = PullsSchema.safeParse(raw);
  if (!parsed.success) {
    return { candidates: [] };
  }
  // Our own case PRs are reviewed by the Verify stage, not as outside PRs.
  const candidates: CaseCandidate[] = parsed.data.filter((pr) => !pr.head.ref.startsWith(OWN_BRANCH_PREFIX)).map((pr) => ({
    ...base(input), kind: "pr_review", priority: "high",
    title: `Review PR #${pr.number}: ${pr.title}`,
    signature: { prNumber: pr.number, headSha: pr.head.sha },
    target: { ref: pr.head.ref, sha: pr.head.sha, prNumber: pr.number },
  }));
  return { candidates };
}

async function sonarIssues(input: PollInput): Promise<CaseCandidate[]> {
  const project = input.repo.sonar;
  if (project === undefined || input.sonar === undefined) {
    return [];
  }
  const q = new URLSearchParams({
    componentKeys: project.projectKey, organization: project.organization, resolved: "false", ps: String(POLL_SONAR_ISSUES),
  });
  const parsed = SonarIssuesSchema.safeParse(await input.sonar.get(`/api/issues/search?${q.toString()}`));
  if (!parsed.success) {
    return [];
  }
  const prefix = `${project.projectKey}:`;
  return parsed.data.issues
    .map((issue) => ({ ...issue, file: issue.component.startsWith(prefix) ? issue.component.slice(prefix.length) : issue.component }))
    // Existing tests are never edited (AGENTS.md), so issues inside them are not ours to fix.
    .filter((issue) => !isTestFile(issue.file))
    .map((issue) => ({
      ...base(input), kind: "sonar_issue" as const, priority: "low" as const,
      title: `Sonar ${issue.rule} in ${issue.file}: ${issue.message}`,
      signature: { issueKey: issue.key },
      target: { ref: "main" },
    }));
}

function isTestFile(file: string): boolean {
  const parts = file.split("/");
  const name = parts.at(-1) ?? "";
  return parts.includes("test") || parts.includes("tests") || parts.includes("__tests__") || /(Tests?|IT)\.\w+$/.test(name) || /\.(test|spec)\.\w+$/.test(name);
}

function base(input: PollInput): Pick<CaseCandidate, "workspaceId" | "repo"> {
  return { workspaceId: input.workspaceId, repo: input.repo.name };
}

/** The night a case belongs to: the date in the workspace's time zone. */
export function nightOf(now: Date, timeZone = "UTC"): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** The queue payload; its case id is the SPEC §7 fingerprint. */
export function candidatePayload(c: CaseCandidate, now: Date, timeZone = "UTC"): CasePayload {
  return {
    caseId: caseId(c.workspaceId, c.repo, c.kind, signatureFor(c.kind, c.signature)),
    workspaceId: c.workspaceId, repo: c.repo, kind: c.kind, title: c.title, night: nightOf(now, timeZone),
    signature: { ...c.signature },
    target: { ...c.target },
  };
}

export interface EnqueueSummary {
  readonly enqueued: number;
  readonly deduped: number;
  /** Over the workspace's nightly cap: left for the next night (and listed in the report). */
  readonly deferred: number;
}

/**
 * The case's latest queue item if it ended for good (failed, not retryable, or out of retries): the case waits in
 * Needs you, and only `restart-from` runs it again.
 */
function parkedItem(items: readonly WorkQueueItem[], payload: CasePayload): WorkQueueItem | undefined {
  const mine = items.filter((i) => i.tenantId === payload.workspaceId && caseIdOf(i) === payload.caseId);
  const latest = [...mine].sort((a, b) => b.enqueueAt - a.enqueueAt)[0];
  return latest?.state === "failed" || latest?.state === "dead" ? latest : undefined;
}

/** Parked queue items already reported, per queue: "parked, waiting for you" is logged once, not on every poll. */
const reportedParked = new WeakMap<CaseQueue, Set<string>>();

function reportParkedOnce(queue: CaseQueue, log: NightLog, payload: CasePayload, item: WorkQueueItem): void {
  const seen = reportedParked.get(queue) ?? new Set<string>();
  reportedParked.set(queue, seen);
  if (seen.has(item.id)) {
    return;
  }
  seen.add(item.id);
  log.write({
    caseId: payload.caseId, agent: "Watchman", event: "case.parked", idempotentSkip: true,
    detail: `${payload.title}: parked, waiting for you; only restart-from runs it again`,
  });
}

/** Put candidates on the fair queue: deduplicated by case id, at most MAX_NEW_CASES_PER_NIGHT per workspace. */
export function enqueueCandidates(queue: CaseQueue, log: NightLog, candidates: readonly CaseCandidate[], now: Date, timeZone = "UTC"): EnqueueSummary {
  const items = queue.list();
  const known = new Set(items.map((item) => `${item.tenantId ?? ""}\u0000${item.idempotencyKey}`));
  const tonight = new Map<string, number>();
  const night = nightOf(now, timeZone);
  for (const item of items) {
    if ((item.payload as Partial<CasePayload> | undefined)?.night === night) {
      tonight.set(item.tenantId ?? "", (tonight.get(item.tenantId ?? "") ?? 0) + 1);
    }
  }
  let enqueued = 0;
  let deduped = 0;
  let deferred = 0;
  for (const c of candidates) {
    const payload = candidatePayload(c, now, timeZone);
    const parked = parkedItem(items, payload);
    if (parked !== undefined) {
      // Same commit: do nothing (a red CI case's id includes the commit SHA, so a newer red commit is a new case).
      reportParkedOnce(queue, log, payload, parked);
      deduped++;
      continue;
    }
    const isKnown = known.has(`${payload.workspaceId}\u0000${payload.caseId}`);
    if (!isKnown && (tonight.get(payload.workspaceId) ?? 0) >= MAX_NEW_CASES_PER_NIGHT) {
      deferred++;
      continue;
    }
    const result = queue.enqueue(payload, c.priority);
    log.write({
      caseId: payload.caseId, agent: "Watchman", event: result.deduped ? "case.deduped" : "case.enqueued",
      idempotentSkip: result.deduped, detail: payload.title,
    });
    if (result.deduped) {
      deduped++;
    } else {
      enqueued++;
      known.add(`${payload.workspaceId}\u0000${payload.caseId}`);
      tonight.set(payload.workspaceId, (tonight.get(payload.workspaceId) ?? 0) + 1);
    }
  }
  if (deferred > 0) {
    log.write({ agent: "Watchman", event: "cases.deferred", detail: `${deferred} case(s) over the nightly cap of ${MAX_NEW_CASES_PER_NIGHT}` });
  }
  return { enqueued, deduped, deferred };
}
