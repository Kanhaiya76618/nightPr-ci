import { api, type CaseDetail, type CaseRow } from "../api.js";
import { STAGE_NAMES } from "../guide/guideState.js";
import { averageStageMs, caseFacts, stageDurations, type LogLine } from "../log-model.js";
import { href } from "../route.js";
import { plainText } from "../plain-text.js";
import { formatDuration, isEndedWithoutFix, settledStages, titleCase } from "../stage-cell.js";
import { Status } from "../status.js";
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
  readonly status?: string;
  readonly endingWhy?: string;
}

/** A case that ended without a fix says so, and why. */
function CaseEnding({ row }: { readonly row: StageRow }) {
  if (row.status === undefined || !isEndedWithoutFix(row.status)) {
    return null;
  }
  return (
    <div className="stage-ending">
      <Status status={row.status} />{row.endingWhy === undefined ? null : <span className="stage-ending-why" title={row.endingWhy}>{plainText(row.endingWhy)}</span>}
    </div>
  );
}

export function StageGrid({ ws, rows, averages }: { readonly ws: string; readonly rows: readonly StageRow[]; readonly averages: Readonly<Record<string, number>> }) {
  if (rows.length === 0) {
    return <EmptyState text="No cases to show yet. When the crew opens one, its seven stages show up here." action={{ href: href.console(ws), label: "Watch the live console" }} />;
  }
  return (
    <div className="scroll-x">
      <table className="grid stage-view">
        <caption className="sr-only">Stage View: recent cases by stage, with durations</caption>
        <thead>
          <tr><th scope="col">Case</th>{STAGE_NAMES.map((s) => <th key={s} scope="col">{titleCase(s)}</th>)}</tr>
          <tr className="averages">
            <th scope="row">Average stage times</th>
            {STAGE_NAMES.map((s) => <td key={s} className="num">{formatDuration(averages[s])}</td>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.caseId}>
              <th scope="row"><a className="row-link" href={href.case(ws, r.caseId)} title={r.title}>{plainText(r.title)}</a><div className="muted num">#{r.caseId} · {r.night}</div><CaseEnding row={r} /></th>
              {r.stages.map((s) => <StageCellView key={s.stage} stage={s.stage} status={s.status} {...(s.durationMs === undefined ? {} : { durationMs: s.durationMs })} />)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function StageViewTab({ ws, cases, tick, lines }: { readonly ws: string; readonly cases: readonly CaseRow[]; readonly tick: number; readonly lines: readonly LogLine[] }) {
  const recent = cases.slice(0, STAGE_VIEW_ROWS);
  const { data, error } = useLoad(() => Promise.all(recent.map((c) => api.case(ws, c.caseId))), `${ws}:${tick}:${recent.map((c) => c.caseId).join(",")}`);
  const facts = caseFacts(lines);
  const now = Date.now();
  const rows = (data ?? []).map((c: CaseDetail): StageRow => {
    const d = stageDurations(facts.get(c.caseId), now);
    const stages = settledStages(c.stages, c.status).map((s) => ({ stage: s.stage, status: s.status, ...(d[s.stage] === undefined ? {} : { durationMs: d[s.stage] }) }));
    return { caseId: c.caseId, title: c.title, night: c.night, status: c.status, ...(c.endingWhy === undefined ? {} : { endingWhy: c.endingWhy }), stages };
  });
  return (
    <section aria-label="Stage View">
      {error === undefined ? null : <p className="alert" role="alert">Could not load the cases: {errorText(error)}</p>}
      {data === undefined && error === undefined && recent.length > 0 ? <Skeleton rows={recent.length} /> : <StageGrid ws={ws} rows={rows} averages={averageStageMs([...facts.values()])} />}
    </section>
  );
}
