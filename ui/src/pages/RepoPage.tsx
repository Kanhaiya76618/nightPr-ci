import { api, type CaseDetail, type CaseRow } from "../api.js";
import { STAGE_NAMES } from "../guide/guideState.js";
import { PageLayout, Sidebar, type SideItem } from "../layout.js";
import { averageStageMs, caseFacts, culprits, flakyTests, stageDurations, type LogLine } from "../log-model.js";
import { ALL_REPOS_LABEL, href } from "../route.js";
import { formatDuration, titleCase } from "../stage-cell.js";
import { Status, StatusDot } from "../status.js";
import { EmptyState, Skeleton } from "../ui/EmptyState.js";
import { StageCellView } from "../ui/StageCell.js";
import { errorText, useLoad } from "../ui/useLoad.js";

/** Most cases the Stage View loads in detail. */
const STAGE_VIEW_ROWS = 15;

export interface StageRow {
  readonly caseId: string;
  readonly title: string;
  readonly night: string;
  readonly stages: readonly { readonly stage: string; readonly status: string; readonly durationMs?: number }[];
}

export function StageGrid({ ws, rows, averages }: { readonly ws: string; readonly rows: readonly StageRow[]; readonly averages: Readonly<Record<string, number>> }) {
  if (rows.length === 0) {
    return <EmptyState text="No cases to show in the Stage View yet." action={{ href: href.console(ws), label: "Watch the live console" }} />;
  }
  return (
    <div className="scroll-x">
      <table className="grid stage-view">
        <caption className="sr-only">Stage View: recent cases by stage, with durations</caption>
        <thead>
          <tr>
            <th scope="col">Case</th>
            {STAGE_NAMES.map((s) => <th key={s} scope="col">{titleCase(s)}</th>)}
          </tr>
          <tr className="averages">
            <th scope="row">Average stage times</th>
            {STAGE_NAMES.map((s) => <td key={s} className="num">{formatDuration(averages[s])}</td>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.caseId}>
              <th scope="row"><a href={href.case(ws, r.caseId)}>#{r.caseId}</a><div className="muted row-title">{r.title}</div><div className="muted num">{r.night}</div></th>
              {r.stages.map((s) => <StageCellView key={s.stage} stage={s.stage} status={s.status} {...(s.durationMs === undefined ? {} : { durationMs: s.durationMs })} />)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const SECTIONS: readonly (Omit<SideItem, "href" | "current"> & { readonly id?: string })[] = [
  { icon: "▦", label: "Status" },
  { icon: "↯", label: "Changes", id: "changes" },
  { icon: "✉", label: "Night reports", id: "reports" },
  { icon: "⚙", label: "Configure", id: "configure" },
  { icon: "☀", label: "Health trend", id: "health" },
  { icon: "≈", label: "Flaky tests", id: "flaky" },
];

export function RepoPage({ ws, section, tick, lines }: { readonly ws: string; readonly section?: string; readonly tick: number; readonly lines: readonly LogLine[] }) {
  const { data, error } = useLoad(() => api.cases(ws), `${ws}:${tick}`);
  const items = SECTIONS.map((s) => ({ ...s, href: href.repo(ws, s.id), current: s.id === section }));
  return (
    <PageLayout sidebar={<Sidebar label="Repo tasks" items={items} />}>
      <h1 className="page-title">{ws} › {ALL_REPOS_LABEL}</h1>
      {error !== undefined ? <p className="alert" role="alert">Could not load cases: {errorText(error)}</p> : null}
      {data === undefined && error === undefined ? <Skeleton rows={5} /> : null}
      {data === undefined ? null : <RepoSection ws={ws} section={section} cases={data} tick={tick} lines={lines} />}
    </PageLayout>
  );
}

function RepoSection(p: { readonly ws: string; readonly section: string | undefined; readonly cases: readonly CaseRow[]; readonly tick: number; readonly lines: readonly LogLine[] }) {
  switch (p.section) {
    case "changes":
      return <Changes ws={p.ws} lines={p.lines} />;
    case "reports":
      return <NightReports ws={p.ws} cases={p.cases} />;
    case "configure":
      return (
        <section><h2>Configure</h2>
          <EmptyState text="The read-only API does not serve nightcrawler.yml; its secret names and settings stay on the crew host." action={{ href: href.dashboard(p.ws), label: "Back to the dashboard" }} />
        </section>
      );
    case "health":
      return <HealthTrend ws={p.ws} cases={p.cases} />;
    case "flaky":
      return <Flaky ws={p.ws} lines={p.lines} />;
    default:
      return <StageViewSection ws={p.ws} cases={p.cases} tick={p.tick} lines={p.lines} />;
  }
}

function StageViewSection({ ws, cases, tick, lines }: { readonly ws: string; readonly cases: readonly CaseRow[]; readonly tick: number; readonly lines: readonly LogLine[] }) {
  const recent = cases.slice(0, STAGE_VIEW_ROWS);
  const { data, error } = useLoad(() => Promise.all(recent.map((c) => api.case(ws, c.caseId))), `${ws}:${tick}:${recent.length}`);
  const facts = caseFacts(lines);
  const now = Date.now();
  const rows = (data ?? []).map((c: CaseDetail): StageRow => {
    const d = stageDurations(facts.get(c.caseId), now);
    return { caseId: c.caseId, title: c.title, night: c.night, stages: c.stages.map((s) => ({ stage: s.stage, status: s.status, ...(d[s.stage] === undefined ? {} : { durationMs: d[s.stage] }) })) };
  });
  return (
    <section>
      <h2>Stage View</h2>
      {error !== undefined ? <p className="alert" role="alert">Could not load the cases: {errorText(error)}</p> : null}
      {data === undefined && error === undefined && recent.length > 0 ? <Skeleton rows={recent.length} /> : <StageGrid ws={ws} rows={rows} averages={averageStageMs([...facts.values()])} />}
    </section>
  );
}

function Changes({ ws, lines }: { readonly ws: string; readonly lines: readonly LogLine[] }) {
  const found = culprits(lines);
  return (
    <section><h2>Changes</h2>
      {found.length === 0
        ? <EmptyState text="Night Bisect has not named a culprit commit tonight." action={{ href: href.repo(ws), label: "See the Stage View" }} />
        : <ul className="list">{found.map((l, i) => <li key={`${l.ts}-${i}`}><a href={href.case(ws, l.caseId ?? "")}>#{l.caseId}</a> {l.what} <span className="muted">{l.why}</span></li>)}</ul>}
    </section>
  );
}

function NightReports({ ws, cases }: { readonly ws: string; readonly cases: readonly CaseRow[] }) {
  const nights = [...new Set(cases.map((c) => c.night))].sort((a, b) => b.localeCompare(a));
  return (
    <section><h2>Night reports</h2>
      {nights.length === 0
        ? <EmptyState text="No night has run yet, so there is no report." action={{ href: href.console(ws), label: "Watch the live console" }} />
        : <ul className="list">{nights.map((n) => <li key={n}><a className="num" href={href.report(ws, n)}>{n}</a></li>)}</ul>}
    </section>
  );
}

function HealthTrend({ ws, cases }: { readonly ws: string; readonly cases: readonly CaseRow[] }) {
  const nights = [...new Set(cases.map((c) => c.night))].sort((a, b) => b.localeCompare(a));
  if (nights.length === 0) {
    return <section><h2>Health trend</h2><EmptyState text="No nights yet to show a trend." action={{ href: href.dashboard(ws), label: "Back to the dashboard" }} /></section>;
  }
  const kinds = ["done", "needs_person", "failed", "running"] as const;
  return (
    <section><h2>Health trend</h2>
      <table className="grid">
        <thead><tr><th scope="col">Night</th>{kinds.map((k) => <th key={k} scope="col"><Status status={k} /></th>)}</tr></thead>
        <tbody>
          {nights.map((n) => (
            <tr key={n}><th scope="row" className="num">{n}</th>{kinds.map((k) => <td key={k} className="num">{cases.filter((c) => c.night === n && c.status === k).length}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Flaky({ ws, lines }: { readonly ws: string; readonly lines: readonly LogLine[] }) {
  const tests = flakyTests(lines);
  return (
    <section><h2>Flaky tests</h2>
      {tests.length === 0
        ? <EmptyState text="Reproduce has found no flaky test tonight." action={{ href: href.repo(ws), label: "See the Stage View" }} />
        : <ul className="list">{tests.map((t) => <li key={`${t.caseId}-${t.test}`}><StatusDot status="needs_person" /> <code>{t.test}</code> in <a href={href.case(ws, t.caseId)}>#{t.caseId}</a></li>)}</ul>}
    </section>
  );
}
