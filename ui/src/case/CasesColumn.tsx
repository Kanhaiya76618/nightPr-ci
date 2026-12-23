import { useState } from "react";
import type { CaseRow } from "../api.js";
import { caseGroup, repoWatch, type CaseGroup, type LogLine } from "../log-model.js";
import { plainText } from "../plain-text.js";
import { href } from "../route.js";
import { isEndedWithoutFix } from "../stage-cell.js";
import { StatusIcon } from "./CaseScreen.js";
import { EmptyState, NO_CASES, Skeleton } from "../ui/EmptyState.js";

type Filter = "all" | Exclude<CaseGroup, "other">;

const FILTERS: readonly { readonly id: Filter; readonly label: string }[] = [
  { id: "all", label: "All" }, { id: "ci", label: "CI failures" }, { id: "pr", label: "PRs" }, { id: "hunt", label: "Bug hunts" },
];

const time = (iso: string): string => iso.slice(11, 16);

export function CaseCards({ ws, cases, selected }: { readonly ws: string; readonly cases: readonly CaseRow[]; readonly selected?: string }) {
  if (cases.length === 0) {
    return <EmptyState text={NO_CASES} action={{ href: href.console(ws), label: "Watch the live console" }} />;
  }
  return (
    <ul className="case-list">
      {cases.map((c) => (
        <li key={c.caseId}>
          <a className="case-item" href={href.case(ws, c.caseId)} aria-current={c.caseId === selected ? "page" : undefined}>
            <span className="case-item-title" title={c.title}><StatusIcon status={c.status} /> {plainText(c.title)}</span>
            {c.endingWhy !== undefined && isEndedWithoutFix(c.status) ? <span className="case-item-why" title={c.endingWhy}>{plainText(c.endingWhy)}</span> : null}
            <time className="muted num" dateTime={c.updatedAt}>{c.night} {time(c.updatedAt)}</time>
          </a>
        </li>
      ))}
    </ul>
  );
}

/** What the Watchman checked and decided, one plain sentence each; collapsed by default. */
export function Activity({ lines }: { readonly lines: readonly LogLine[] }) {
  const watch = repoWatch(lines);
  return (
    <details className="activity">
      <summary className="col-title">Activity</summary>
      {watch.length === 0 ? <p className="muted">Nothing checked since this page opened.</p> : (
        <ol className="watch">
          {watch.map((w) => (
            <li key={w.text}>
              <time className="watch-time num">{time(w.ts)}</time> {w.count > 1 ? `${w.text} (${w.count} times)` : w.text}
            </li>
          ))}
        </ol>
      )}
    </details>
  );
}

/** The cases that wait for a person, each with why (e.g. it ran out of attempts, with its last error). */
export function NeedsYou({ ws, cases }: { readonly ws: string; readonly cases: readonly CaseRow[] }) {
  const needs = cases.filter((c) => c.status === "needs_person");
  return (
    <section className="needs-box" aria-label="Needs you">
      <a className="needs-you" data-tour="needs-you" href={needs[0] === undefined ? href.home(ws) : href.case(ws, needs[0].caseId)}>
        <span aria-hidden="true">!</span> Needs you ({needs.length})
      </a>
      {needs.length === 0 ? null : (
        <ul className="needs-list">
          {needs.map((c) => (
            <li key={c.caseId}>
              <a className="row-link" href={href.case(ws, c.caseId)} title={c.title}>{plainText(c.title)}</a>
              {c.needsYou === undefined ? null : <p className="needs-why" title={c.needsYou}>{plainText(c.needsYou)}</p>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The left column: filter tabs, case cards, the Needs you link and the Activity log. */
export function CasesColumn({ ws, cases, lines, selected }: { readonly ws: string; readonly cases: readonly CaseRow[] | undefined; readonly lines: readonly LogLine[]; readonly selected?: string }) {
  const [filter, setFilter] = useState<Filter>("all");
  const shown = (cases ?? []).filter((c) => filter === "all" || caseGroup(c) === filter);
  return (
    <nav className="cases-col" aria-label="Cases" data-tour="queue">
      <h2 className="col-title">Cases</h2>
      <div className="filters" role="group" aria-label="Filter cases">
        {FILTERS.map((f) => <button key={f.id} type="button" className="filter" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>{f.label}</button>)}
      </div>
      <NeedsYou ws={ws} cases={cases ?? []} />
      {cases === undefined ? <Skeleton rows={4} /> : <CaseCards ws={ws} cases={shown} {...(selected === undefined ? {} : { selected })} />}
      <Activity lines={lines} />
    </nav>
  );
}
