import { errorText } from "../cli/output.js";
import { REPO_POLL_MS } from "../constants.js";
import { NightLog } from "../log/night-log.js";
import type { Paths } from "../paths.js";
import type { CaseQueue } from "../queue/case-queue.js";
import type { WorkspaceConfig } from "../schemas/config.js";
import { dueWorkspaces, interleave, markNightRun } from "./nightly.js";
import { enqueueCandidates, pollRepo, type CaseCandidate, type EnqueueSummary, type GithubReader, type SonarReader } from "./sources.js";

/**
 * One live scheduler tick: poll every workspace whose night is due or whose last poll is older than
 * REPO_POLL_MS, interleave their candidates across workspaces (rotating who goes first each night), and put
 * them on the fair queue. A workspace whose poll fails is logged and skipped; the others go on.
 */
export interface LiveTickInput {
  readonly paths: Paths;
  readonly workspaces: readonly WorkspaceConfig[];
  readonly queue: CaseQueue;
  readonly readers: (ws: WorkspaceConfig) => { github: GithubReader; sonar?: SonarReader };
  readonly now: Date;
  /** Last poll time (ms) per workspace. */
  readonly lastPoll: ReadonlyMap<string, number>;
}

export interface LiveTickResult {
  readonly lastPoll: ReadonlyMap<string, number>;
  readonly polled: readonly string[];
  readonly summary: EnqueueSummary;
}

const DAY_MS = 24 * 60 * 60_000;

export async function liveTick(input: LiveTickInput): Promise<LiveTickResult> {
  const nowMs = input.now.getTime();
  const due = new Map(dueWorkspaces(input.paths, input.workspaces, input.now).map((d) => [d.workspaceId, d.dueAt]));
  const toPoll = input.workspaces.filter((ws) => ws.repos.length > 0
    && (due.has(ws.id) || nowMs - (input.lastPoll.get(ws.id) ?? Number.NEGATIVE_INFINITY) >= REPO_POLL_MS));
  const groups = await Promise.all(toPoll.map(async (ws) => ({ workspaceId: ws.id, items: await pollWorkspace(input, ws) })));
  const ordered = interleave(groups.flatMap((g) => (g.items === undefined ? [] : [{ workspaceId: g.workspaceId, items: g.items }])),
    Math.floor(nowMs / DAY_MS));
  let summary: EnqueueSummary = { enqueued: 0, deduped: 0, deferred: 0 };
  for (const candidate of ordered) {
    const ws = input.workspaces.find((w) => w.id === candidate.workspaceId);
    const one = enqueueCandidates(input.queue, new NightLog(input.paths, candidate.workspaceId), [candidate], input.now, ws?.schedule?.tz ?? "UTC");
    summary = { enqueued: summary.enqueued + one.enqueued, deduped: summary.deduped + one.deduped, deferred: summary.deferred + one.deferred };
  }
  const polledOk = groups.filter((g) => g.items !== undefined).map((g) => g.workspaceId);
  for (const id of polledOk) {
    const dueAt = due.get(id);
    if (dueAt !== undefined) {
      markNightRun(input.paths, id, dueAt);
    }
  }
  const lastPoll = new Map(input.lastPoll);
  polledOk.forEach((id) => lastPoll.set(id, nowMs));
  return { lastPoll, polled: polledOk, summary };
}

/** Every repo of one workspace; undefined (and a log line) when a poll fails. */
async function pollWorkspace(input: LiveTickInput, ws: WorkspaceConfig): Promise<CaseCandidate[] | undefined> {
  try {
    const readers = input.readers(ws);
    const lists = await Promise.all(ws.repos.map((repo) => pollRepo({ workspaceId: ws.id, repo, ...readers })));
    return lists.flat();
  } catch (error) {
    new NightLog(input.paths, ws.id).write({ agent: "Watchman", event: "poll.failed", detail: errorText(error) });
    return undefined;
  }
}
