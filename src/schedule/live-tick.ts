import { errorText } from "../cli/output.js";
import { SOURCE_BACKOFF_MAX_MS, SOURCE_POLL_MS } from "../constants.js";
import { NightLog } from "../log/night-log.js";
import type { Paths } from "../paths.js";
import type { CaseQueue } from "../queue/case-queue.js";
import type { WorkspaceConfig } from "../schemas/config.js";
import { DEFAULT_BRANCH_REF } from "../tools/github-port.js";
import { GithubRateLimited } from "../tools/github-live.js";
import { dueWorkspaces, interleave, markNightRun } from "./nightly.js";
import {
  enqueueCandidates, pollSource, sourcesOf, type CaseCandidate, type EnqueueSummary, type GithubReader, type SonarReader, type SourceId,
} from "./sources.js";

/**
 * One live scheduler tick. Each case source (per workspace, repo and source) has its own next poll time: every
 * SOURCE_POLL_MS when healthy; when what it reads isn't there (no night-integration branch, a 404 or 422) it is
 * a quiet "nothing to do", logged once; repeated failures back off exponentially; a rate limit waits for
 * GitHub's reset. A due night polls every healthy source once and is marked as run, whatever the sources say.
 */
export interface SourceState {
  readonly nextAt: number;
  readonly failures: number;
  readonly missingLogged: boolean;
  readonly limited: boolean;
}

export type PollState = ReadonlyMap<string, SourceState>;

export interface LiveTickInput {
  readonly paths: Paths;
  readonly workspaces: readonly WorkspaceConfig[];
  readonly queue: CaseQueue;
  readonly readers: (ws: WorkspaceConfig) => { github: GithubReader; sonar?: SonarReader };
  readonly now: Date;
  readonly state: PollState;
}

export interface LiveTickResult {
  readonly state: PollState;
  /** Workspaces where at least one source was read successfully this tick. */
  readonly polled: readonly string[];
  readonly summary: EnqueueSummary;
}

const DAY_MS = 24 * 60 * 60_000;
type Repo = WorkspaceConfig["repos"][number];

/** The wait after the n-th failure in a row: SOURCE_POLL_MS, doubling, capped. */
export function failureBackoff(failures: number): number {
  return Math.min(SOURCE_POLL_MS * 2 ** Math.max(0, failures - 1), SOURCE_BACKOFF_MAX_MS);
}

export async function liveTick(input: LiveTickInput): Promise<LiveTickResult> {
  const due = new Map(dueWorkspaces(input.paths, input.workspaces, input.now).map((d) => [d.workspaceId, d.dueAt]));
  const results = await Promise.all(input.workspaces.filter((ws) => ws.repos.length > 0).map((ws) => pollWorkspace(input, ws, due.has(ws.id))));
  const ordered = interleave(results.map((r) => ({ workspaceId: r.workspaceId, items: [...r.candidates, ...huntCandidates(input, r.workspaceId, due.get(r.workspaceId))] })),
    Math.floor(input.now.getTime() / DAY_MS));
  let summary: EnqueueSummary = { enqueued: 0, deduped: 0, deferred: 0 };
  for (const candidate of ordered) {
    const ws = input.workspaces.find((w) => w.id === candidate.workspaceId);
    const one = enqueueCandidates(input.queue, new NightLog(input.paths, candidate.workspaceId), [candidate], input.now, ws?.schedule?.tz ?? "UTC");
    summary = { enqueued: summary.enqueued + one.enqueued, deduped: summary.deduped + one.deduped, deferred: summary.deferred + one.deferred };
  }
  // A due night is marked whatever the sources answered: a failing source must not make it due on every tick.
  due.forEach((dueAt, id) => markNightRun(input.paths, id, dueAt));
  const state = new Map(input.state);
  results.forEach((r) => r.updates.forEach(([key, s]) => state.set(key, s)));
  return { state, polled: results.filter((r) => r.ok).map((r) => r.workspaceId), summary };
}

/** A due night starts one `repo_hunt` case per repo with a `hunt:` block, on the default branch (its id names the night). */
function huntCandidates(input: LiveTickInput, workspaceId: string, dueAt: string | undefined): CaseCandidate[] {
  const ws = input.workspaces.find((w) => w.id === workspaceId);
  if (ws === undefined || dueAt === undefined) {
    return [];
  }
  return ws.repos.filter((r) => r.hunt !== undefined).map((r) => ({
    workspaceId, repo: r.name, kind: "repo_hunt" as const, priority: "low" as const,
    title: `Repo bug hunt on ${r.name}`, signature: { summary: `hunt:${r.name}:${dueAt}` }, target: { ref: DEFAULT_BRANCH_REF },
  }));
}

interface WorkspaceResult {
  readonly workspaceId: string;
  readonly candidates: CaseCandidate[];
  readonly updates: [string, SourceState][];
  readonly ok: boolean;
}

function isDue(s: SourceState | undefined, nightDue: boolean, nowMs: number): boolean {
  return s === undefined || nowMs >= s.nextAt || (nightDue && s.failures === 0 && !s.limited);
}

/** Poll the due sources of one workspace, one after another (a rate limit stops the next ones from sending). */
async function pollWorkspace(input: LiveTickInput, ws: WorkspaceConfig, nightDue: boolean): Promise<WorkspaceResult> {
  const nowMs = input.now.getTime();
  const todo = ws.repos.flatMap((repo) => sourcesOf(repo).map((source) => ({ repo, source, key: `${ws.id}\u0000${repo.name}\u0000${source}` })))
    .filter((t) => isDue(input.state.get(t.key), nightDue, nowMs));
  const result: WorkspaceResult = { workspaceId: ws.id, candidates: [], updates: [], ok: false };
  if (todo.length === 0) {
    return result;
  }
  const log = new NightLog(input.paths, ws.id);
  let readers: ReturnType<LiveTickInput["readers"]> | undefined;
  let readersError: unknown;
  try {
    readers = input.readers(ws);
  } catch (error) {
    readersError = error;
  }
  let ok = false;
  for (const t of todo) {
    const prev = input.state.get(t.key);
    const one = readers === undefined
      ? { candidates: [], next: failed(log, t.repo, t.source, prev, nowMs, readersError) }
      : await pollOne({ ws, repo: t.repo, source: t.source, readers, prev, nowMs, log });
    result.candidates.push(...one.candidates);
    result.updates.push([t.key, one.next]);
    ok = ok || (one.next.failures === 0 && !one.next.limited);
  }
  return { ...result, ok };
}

interface PollOneInput {
  readonly ws: WorkspaceConfig;
  readonly repo: Repo;
  readonly source: SourceId;
  readonly readers: { github: GithubReader; sonar?: SonarReader };
  readonly prev: SourceState | undefined;
  readonly nowMs: number;
  readonly log: NightLog;
}

async function pollOne(p: PollOneInput): Promise<{ candidates: CaseCandidate[]; next: SourceState }> {
  const healthy = { nextAt: p.nowMs + SOURCE_POLL_MS, failures: 0, limited: false };
  try {
    const r = await pollSource({ workspaceId: p.ws.id, repo: p.repo, ...p.readers }, p.source);
    if (r.missing === undefined) {
      return { candidates: r.candidates, next: { ...healthy, missingLogged: false } };
    }
    if (p.prev?.missingLogged !== true) {
      p.log.write({ agent: "Watchman", event: "source.missing",
        detail: `${p.repo.name} ${p.source}: ${r.missing}; nothing to do, checked again every ${SOURCE_POLL_MS / 60_000} min` });
    }
    return { candidates: [], next: { ...healthy, missingLogged: true } };
  } catch (error) {
    if (error instanceof GithubRateLimited) {
      const nextAt = Math.max(error.untilMs, healthy.nextAt);
      p.log.write({ agent: "Watchman", event: "poll.rate_limited", detail: `${p.repo.name} ${p.source}: next poll at ${new Date(nextAt).toISOString()}` });
      return { candidates: [], next: { nextAt, failures: p.prev?.failures ?? 0, missingLogged: p.prev?.missingLogged ?? false, limited: true } };
    }
    return { candidates: [], next: failed(p.log, p.repo, p.source, p.prev, p.nowMs, error) };
  }
}

function failed(log: NightLog, repo: Repo, source: SourceId, prev: SourceState | undefined, nowMs: number, error: unknown): SourceState {
  const failures = (prev?.failures ?? 0) + 1;
  const wait = failureBackoff(failures);
  log.write({ agent: "Watchman", event: "poll.failed",
    detail: `${repo.name} ${source}: ${errorText(error)}; failure ${failures} in a row, next try in ${Math.round(wait / 60_000)} min` });
  return { nextAt: nowMs + wait, failures, missingLogged: prev?.missingLogged ?? false, limited: false };
}
