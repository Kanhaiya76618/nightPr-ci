/**
 * What the UI derives from the workspace's night log (the SSE stream the read-only API already serves): stage
 * durations, steps, cost, who works on what, the waiting queue and the resume line. Pure functions, no fetches.
 */
export interface LogSource {
  readonly type: string;
  readonly ref: string;
  readonly url?: string;
  readonly excerpt?: string;
}

export interface LogLine {
  readonly ts: string;
  readonly ws: string;
  readonly night: string;
  readonly caseId: string | null;
  readonly agent: string;
  readonly stage: string | null;
  readonly step: string | null;
  readonly event: string;
  readonly detail: string;
  readonly costUsd?: number;
  readonly resumed?: boolean;
  readonly idempotentSkip?: boolean;
  readonly what?: string;
  readonly why?: string;
  readonly source?: LogSource;
}

export interface CaseFacts {
  readonly caseId: string;
  readonly enqueuedAt?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly steps: number;
  readonly costUsd: number;
  readonly worker?: string;
  readonly resumeLine?: string;
  /** Duration of each finished stage (its last run, after a resume). */
  readonly stageMs: Readonly<Record<string, number>>;
  /** Start of each stage that is running now. */
  readonly runningSince: Readonly<Record<string, string>>;
}

const END_EVENTS = new Set(["case.completed", "case.failed", "case.live_failed", "case.needs_person"]);

const ms = (ts: string): number => Date.parse(ts);

function emptyFacts(caseId: string): CaseFacts {
  return { caseId, steps: 0, costUsd: 0, stageMs: {}, runningSince: {} };
}

function stageEvent(f: CaseFacts, l: LogLine): CaseFacts {
  const stage = l.stage ?? "";
  if (l.event === "stage.started") {
    return { ...f, startedAt: f.startedAt ?? l.ts, runningSince: { ...f.runningSince, [stage]: l.ts } };
  }
  const since = f.runningSince[stage];
  const running = Object.fromEntries(Object.entries(f.runningSince).filter(([s]) => s !== stage));
  const stageMs = since === undefined ? f.stageMs : { ...f.stageMs, [stage]: ms(l.ts) - ms(since) };
  return { ...f, stageMs, runningSince: running };
}

function applyFact(f: CaseFacts, l: LogLine): CaseFacts {
  const costed = (l.costUsd ?? 0) > 0 ? { ...f, costUsd: f.costUsd + (l.costUsd ?? 0) } : f;
  switch (l.event) {
    case "case.enqueued":
      return { ...costed, enqueuedAt: costed.enqueuedAt ?? l.ts };
    case "case.leased":
      return { ...costed, worker: l.agent, startedAt: costed.startedAt ?? l.ts, endedAt: undefined };
    case "case.resumed":
      return { ...costed, resumeLine: resumeBanner(l.detail) ?? l.detail, runningSince: {} };
    case "stage.started":
    case "stage.finished":
    case "stage.failed":
      return stageEvent(costed, l);
    case "step.finished":
      return { ...costed, steps: costed.steps + 1 };
    default:
      return END_EVENTS.has(l.event) ? { ...costed, endedAt: l.ts, runningSince: {} } : costed;
  }
}

/** Facts per case, in log order. */
export function caseFacts(lines: readonly LogLine[]): ReadonlyMap<string, CaseFacts> {
  const out = new Map<string, CaseFacts>();
  for (const l of lines) {
    if (l.caseId !== null) {
      out.set(l.caseId, applyFact(out.get(l.caseId) ?? emptyFacts(l.caseId), l));
    }
  }
  return out;
}

/** Finished stage durations, plus the time so far of a running stage. */
export function stageDurations(f: CaseFacts | undefined, now: number): Readonly<Record<string, number>> {
  if (f === undefined) {
    return {};
  }
  const running = Object.fromEntries(Object.entries(f.runningSince).map(([s, ts]) => [s, now - ms(ts)]));
  return { ...f.stageMs, ...running };
}

export function tookMs(f: CaseFacts | undefined, now: number): number | undefined {
  if (f?.startedAt === undefined) {
    return undefined;
  }
  return (f.endedAt === undefined ? now : ms(f.endedAt)) - ms(f.startedAt);
}

/** Mean duration of each stage over the cases that finished it. */
export function averageStageMs(facts: readonly CaseFacts[]): Readonly<Record<string, number>> {
  const sums = new Map<string, { total: number; n: number }>();
  for (const f of facts) {
    for (const [stage, d] of Object.entries(f.stageMs)) {
      const s = sums.get(stage) ?? { total: 0, n: 0 };
      sums.set(stage, { total: s.total + d, n: s.n + 1 });
    }
  }
  return Object.fromEntries([...sums].map(([stage, s]) => [stage, s.total / s.n]));
}

export interface Executor {
  readonly worker: string;
  readonly busy: boolean;
  readonly ws?: string;
  readonly caseId?: string;
}

/** Workers seen in the log as executors: busy with a leased case until that case ends. */
export function crew(lines: readonly LogLine[]): readonly Executor[] {
  const byWorker = new Map<string, Executor>();
  for (const l of lines) {
    if (l.event === "case.leased" && l.caseId !== null) {
      byWorker.set(l.agent, { worker: l.agent, busy: true, ws: l.ws, caseId: l.caseId });
    } else if (END_EVENTS.has(l.event)) {
      for (const [w, e] of byWorker) {
        if (e.busy && e.caseId === l.caseId) {
          byWorker.set(w, { worker: w, busy: false });
        }
      }
    }
  }
  return [...byWorker.values()].sort((a, b) => a.worker.localeCompare(b.worker));
}

/** "2 workers" for the top bar (busy or idle is shown next to it). */
export function crewStatus(executors: readonly Executor[]): string {
  if (executors.length === 0) {
    return "no workers seen yet";
  }
  return `${executors.length} ${executors.length === 1 ? "worker" : "workers"}`;
}

export interface WatchLine {
  readonly ts: string;
  readonly text: string;
}

/** Most Repo watch lines shown. */
export const REPO_WATCH_MAX = 20;

/** What the Watchman checked and decided, newest first, one line each ("19:42 case opened: …"). */
export function repoWatch(lines: readonly LogLine[]): readonly WatchLine[] {
  const said = (l: LogLine): string => {
    if (l.event === "case.enqueued") {
      return `case opened: ${l.detail}`;
    }
    if (l.event === "case.deduped") {
      return `already has a case: ${l.detail}`;
    }
    return l.event === "narrate" ? `${l.what ?? ""}` : l.detail;
  };
  return lines
    .filter((l) => l.agent === "Watchman" && l.event !== "narrate" && (l.detail !== "" || l.what !== undefined))
    .map((l) => ({ ts: l.ts, text: said(l) }))
    .reverse()
    .slice(0, REPO_WATCH_MAX);
}

export type CaseGroup = "ci" | "pr" | "hunt" | "other";

const KIND_GROUP: Readonly<Record<string, CaseGroup>> = {
  compile_error: "ci", test_failure: "ci", flaky_test: "ci", dependency_break: "ci", infra_error: "ci",
  pr_review: "pr", repo_hunt: "hunt", repo_bug: "hunt",
};

export const GROUP_LABEL: Readonly<Record<CaseGroup, string>> = { ci: "CI failure", pr: "PR review", hunt: "Bug hunt", other: "Other" };

/**
 * The case's group for the filter tabs: its `kind` when the API sends one; otherwise the title, which the crew
 * writes with a fixed prefix (src/schedule/sources.ts, src/hunt/repo-hunt.ts).
 */
export function caseGroup(c: { readonly kind?: string; readonly title: string }): CaseGroup {
  if (c.kind !== undefined) {
    return KIND_GROUP[c.kind] ?? "other";
  }
  if (c.title.startsWith("Review PR #")) {
    return "pr";
  }
  if (c.title.startsWith("Bug in ") || c.title.toLowerCase().includes("bug hunt")) {
    return "hunt";
  }
  return c.title.startsWith("Sonar ") ? "other" : "ci";
}

export interface QueuedCase {
  readonly ws: string;
  readonly caseId: string;
  readonly title: string;
  readonly position: number;
}

/** Cases enqueued and not yet leased, in fair-queue order of arrival, numbered per workspace. */
export function nightQueue(lines: readonly LogLine[]): readonly QueuedCase[] {
  const waiting = new Map<string, { ws: string; caseId: string; title: string }>();
  for (const l of lines) {
    if (l.caseId === null) {
      continue;
    }
    if (l.event === "case.enqueued") {
      waiting.set(l.caseId, { ws: l.ws, caseId: l.caseId, title: l.detail });
    } else if (l.event === "case.leased" || END_EVENTS.has(l.event)) {
      waiting.delete(l.caseId);
    }
  }
  const counts = new Map<string, number>();
  return [...waiting.values()].map((c) => {
    const position = (counts.get(c.ws) ?? 0) + 1;
    counts.set(c.ws, position);
    return { ...c, position };
  });
}

/**
 * The crash banner from the worker's resume line: "Resumed case X at Reproduce (stage 3 of 7). Skipped 2 finished
 * stages and 9 finished steps." becomes "Resumed at Reproduce after restart: skipped 2 finished stages and 9 finished steps".
 */
export function resumeBanner(detail: string): string | undefined {
  const at = detail.indexOf(" at ");
  const paren = detail.indexOf(" (stage ");
  const skipped = detail.indexOf("Skipped ");
  if (!detail.startsWith("Resumed case ") || at < 0 || paren < at) {
    return undefined;
  }
  const stage = detail.slice(at + 4, paren);
  const rest = skipped < 0 ? "" : `: skipped ${detail.slice(skipped + 8).replace(/\.$/, "")}`;
  return `Resumed at ${stage} after restart${rest}`;
}

export interface Weather {
  readonly icon: string;
  readonly label: string;
}

const WEATHER: readonly string[] = ["⛈", "🌧", "🌥", "⛅", "🌤", "☀"];

/** Health over the last five nights with cases: a night is healthy when no case in it failed. */
export function weather(cases: readonly { readonly night: string; readonly status: string }[]): Weather {
  const nights = [...new Set(cases.map((c) => c.night))].sort((a, b) => b.localeCompare(a)).slice(0, 5);
  if (nights.length === 0) {
    return { icon: "○", label: "no nights yet" };
  }
  const healthy = nights.filter((n) => !cases.some((c) => c.night === n && c.status === "failed")).length;
  const icon = WEATHER[Math.round((healthy / nights.length) * (WEATHER.length - 1))] ?? "○";
  return { icon, label: `${healthy} of the last ${nights.length} nights healthy` };
}

/** Test ids Reproduce called flaky ("...; flaky: A.b, C.d"), from its narration. */
export function flakyTests(lines: readonly LogLine[]): readonly { readonly test: string; readonly caseId: string }[] {
  const out: { test: string; caseId: string }[] = [];
  for (const l of lines) {
    const why = l.event === "narrate" && l.stage === "reproduce" ? l.why ?? "" : "";
    const at = why.indexOf("flaky: ");
    if (at >= 0 && l.caseId !== null) {
      const id = l.caseId;
      why.slice(at + 7).split(",").map((t) => t.trim()).filter((t) => t !== "").forEach((test) => out.push({ test, caseId: id }));
    }
  }
  return out;
}

/** Night Bisect's culprit lines. */
export function culprits(lines: readonly LogLine[]): readonly LogLine[] {
  return lines.filter((l) => l.event === "narrate" && l.what?.startsWith("Night Bisect") === true);
}
