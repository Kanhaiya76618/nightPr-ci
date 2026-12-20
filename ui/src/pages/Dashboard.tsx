import { api, type CaseRow } from "../api.js";
import { PageLayout, Panel, Sidebar } from "../layout.js";
import { caseFacts, crew, nightQueue, tookMs, weather, type CaseFacts, type Executor, type LogLine, type QueuedCase, type Weather } from "../log-model.js";
import { ALL_REPOS_LABEL, href } from "../route.js";
import { formatDuration } from "../stage-cell.js";
import { StatusDot } from "../status.js";
import { EmptyState, Skeleton } from "../ui/EmptyState.js";
import { errorText, useLoad } from "../ui/useLoad.js";

export interface Job {
  readonly repo: string;
  readonly href: string;
  readonly status: string;
  readonly weather: Weather;
  readonly lastSuccess?: CaseRow;
  readonly lastFailure?: CaseRow;
  readonly lastDurationMs?: number;
  readonly running: number;
}

const FAILED = new Set(["failed", "needs_person"]);

/** One job per repo; cases carry no repo in the read model, so a workspace has one job, "all repos". */
export function jobsOf(ws: string, cases: readonly CaseRow[], facts: ReadonlyMap<string, CaseFacts>, now: number): Job[] {
  const groups = new Map<string, CaseRow[]>();
  for (const c of cases) {
    const repo = c.repo ?? ALL_REPOS_LABEL;
    groups.set(repo, [...(groups.get(repo) ?? []), c]);
  }
  return [...groups].map(([repo, rows]) => {
    const newest = [...rows].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const finished = newest.find((c) => c.status !== "running" && c.status !== "pending");
    const lastSuccess = newest.find((c) => c.status === "done");
    const lastFailure = newest.find((c) => FAILED.has(c.status));
    return {
      repo,
      href: href.repo(ws),
      status: newest[0]?.status ?? "pending",
      weather: weather(rows),
      ...(lastSuccess === undefined ? {} : { lastSuccess }),
      ...(lastFailure === undefined ? {} : { lastFailure }),
      ...(finished === undefined ? {} : { lastDurationMs: tookMs(facts.get(finished.caseId), now) }),
      running: rows.filter((c) => c.status === "running").length,
    };
  });
}

function CaseLink({ ws, c }: { readonly ws: string; readonly c: CaseRow | undefined }) {
  if (c === undefined) {
    return <span className="muted">never</span>;
  }
  return <><a href={href.case(ws, c.caseId)}>#{c.caseId}</a> <span className="muted num">{c.night}</span></>;
}

/** "Run now" only explains: the UI is read-only, the crew host queues a case. */
function RunNow({ ws, repo }: { readonly ws: string; readonly repo: string }) {
  const target = repo === ALL_REPOS_LABEL ? "<repo>" : repo;
  return (
    <details className="run-now">
      <summary className="btn btn-small"><span aria-hidden="true">▶</span> Run now</summary>
      <div className="popover">This page is read-only. On the crew host run <code>nightcrawler run-now {ws} {target}</code></div>
    </details>
  );
}

export function JobTable({ ws, jobs }: { readonly ws: string; readonly jobs: readonly Job[] }) {
  if (jobs.length === 0) {
    return <EmptyState text={`No cases yet in ${ws}.`} action={{ href: href.console(ws), label: "Watch the live console" }} />;
  }
  return (
    <table className="grid jobs">
      <thead>
        <tr><th scope="col">S</th><th scope="col">W</th><th scope="col">Repo</th><th scope="col">Last success</th><th scope="col">Last failure</th><th scope="col">Last duration</th><th scope="col"><span className="sr-only">Actions</span></th></tr>
      </thead>
      <tbody>
        {jobs.map((j) => (
          <tr key={j.repo}>
            <td><StatusDot status={j.status} /></td>
            <td><span className="weather" title={j.weather.label}><span aria-hidden="true">{j.weather.icon}</span><span className="sr-only">{j.weather.label}</span></span></td>
            <td><a href={j.href}>{j.repo}</a>{j.running > 0 ? <span className="muted"> · {j.running} running</span> : null}</td>
            <td><CaseLink ws={ws} c={j.lastSuccess} /></td>
            <td><CaseLink ws={ws} c={j.lastFailure} /></td>
            <td className="num">{formatDuration(j.lastDurationMs)}</td>
            <td><RunNow ws={ws} repo={j.repo} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function NightQueue({ queue }: { readonly queue: readonly QueuedCase[] }) {
  if (queue.length === 0) {
    return <p className="muted">No case is waiting.</p>;
  }
  return (
    <ol className="queue">
      {queue.map((q) => (
        <li key={q.caseId}><span className="num">#{q.position}</span> {q.title} <span className="muted">({q.ws}, fair-share position {q.position})</span></li>
      ))}
    </ol>
  );
}

export function Crew({ executors }: { readonly executors: readonly Executor[] }) {
  if (executors.length === 0) {
    return <p className="muted">No worker has taken a case yet.</p>;
  }
  return (
    <table className="grid executors">
      <tbody>
        {executors.map((e, i) => (
          <tr key={e.worker}>
            <td className="num">{i + 1}</td>
            <td title={e.worker}>
              <span className={e.busy ? "exec exec-busy" : "exec exec-idle"}><span aria-hidden="true">{e.busy ? "●" : "○"}</span> {e.busy ? "Busy" : "Idle"}</span>
              {e.busy && e.ws !== undefined && e.caseId !== undefined
                ? <> {e.ws} · <a href={href.case(e.ws, e.caseId)}>#{e.caseId}</a></>
                : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Dashboard({ ws, tick, lines, query }: { readonly ws: string; readonly tick: number; readonly lines: readonly LogLine[]; readonly query: string }) {
  const { data, error } = useLoad(() => api.cases(ws), `${ws}:${tick}`);
  const facts = caseFacts(lines);
  const needs = (data ?? []).filter((c) => c.status === "needs_person");
  const found = query === "" ? [] : (data ?? []).filter((c) => `${c.caseId} ${c.title}`.toLowerCase().includes(query.toLowerCase()));
  const sidebar = (
    <Sidebar label="Dashboard tasks" items={[
      { icon: "▦", label: "Stage View", href: href.repo(ws) },
      { icon: "▤", label: "Live console", href: href.console(ws) },
      { icon: "✉", label: "Morning report", href: href.report(ws), tour: "report" },
      { icon: "!", label: `Needs you (${needs.length})`, href: needs[0] === undefined ? href.dashboard(ws) : href.case(ws, needs[0].caseId), tour: "needs-you" },
    ]} />
  );
  const aside = (
    <>
      <Panel title="Night queue" tour="queue"><NightQueue queue={nightQueue(lines)} /></Panel>
      <Panel title="Crew"><Crew executors={crew(lines)} /></Panel>
    </>
  );
  return (
    <PageLayout sidebar={sidebar} aside={aside}>
      <h1 className="page-title">{ws}</h1>
      {query === "" ? null : <SearchResults ws={ws} query={query} found={found} />}
      {error !== undefined ? <p className="alert" role="alert">Could not load cases: {errorText(error)}</p> : null}
      {data === undefined && error === undefined ? <Skeleton rows={3} /> : null}
      {data === undefined ? null : <JobTable ws={ws} jobs={jobsOf(ws, data, facts, Date.now())} />}
    </PageLayout>
  );
}

function SearchResults({ ws, query, found }: { readonly ws: string; readonly query: string; readonly found: readonly CaseRow[] }) {
  if (found.length === 0) {
    return <EmptyState text={`No case matches "${query}".`} action={{ href: href.repo(ws), label: "Browse all cases" }} />;
  }
  return (
    <ul className="search-results" aria-label={`Cases matching ${query}`}>
      {found.map((c) => <li key={c.caseId}><StatusDot status={c.status} /> <a href={href.case(ws, c.caseId)}>#{c.caseId}</a> {c.title}</li>)}
    </ul>
  );
}
