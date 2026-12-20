import { Fragment, type ReactNode } from "react";
import { api, isNotFound, type CaseRow } from "../api.js";
import { PageLayout, Sidebar } from "../layout.js";
import { href } from "../route.js";
import { EmptyState, Skeleton } from "../ui/EmptyState.js";
import { errorText, useLoad } from "../ui/useLoad.js";

/** `[text](https://...)` links, http(s) only; everything else stays text. */
const LINK = /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g;

export function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(LINK)) {
    const at = m.index;
    out.push(text.slice(last, at), <a key={at} href={m[2]} target="_blank" rel="noreferrer">{m[1]}</a>);
    last = at + m[0].length;
  }
  out.push(text.slice(last));
  return out.filter((n) => n !== "");
}

/** The report's markdown (headings, bullets, paragraphs, links), rendered without HTML injection. */
export function ReportMarkdown({ markdown }: { readonly markdown: string }) {
  return (
    <article className="report">
      {markdown.split("\n").map((raw, i) => {
        const line = raw.trimEnd();
        if (line.startsWith("## ")) {
          return <h3 key={i}>{inline(line.slice(3))}</h3>;
        }
        if (line.startsWith("# ")) {
          return <h2 key={i}>{inline(line.slice(2))}</h2>;
        }
        if (line.startsWith("- ") || line.startsWith("* ")) {
          return <p key={i} className="report-item"><span aria-hidden="true">• </span>{inline(line.slice(2))}</p>;
        }
        return line === "" ? <Fragment key={i} /> : <p key={i}>{inline(line)}</p>;
      })}
    </article>
  );
}

const today = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export function ReportPage({ ws, night, cases }: { readonly ws: string; readonly night?: string; readonly cases: readonly CaseRow[] }) {
  const nights = [...new Set(cases.map((c) => c.night))].sort((a, b) => b.localeCompare(a));
  const shown = night ?? nights[0] ?? today();
  const { data, error } = useLoad(() => api.report(ws, shown), `${ws}:${shown}`);
  const sidebar = (
    <Sidebar label="Report nights" items={[
      { icon: "◂", label: "Back to Dashboard", href: href.dashboard(ws) },
      ...nights.map((n) => ({ icon: "✉", label: n, href: href.report(ws, n), current: n === shown })),
    ]} />
  );
  let body;
  if (error !== undefined) {
    body = isNotFound(error)
      ? <EmptyState text={`The crew has not written a report for ${shown} yet.`} action={{ href: href.console(ws), label: "Watch the live console" }} />
      : <p className="alert" role="alert">Could not load the report: {errorText(error)}</p>;
  } else {
    body = data === undefined ? <Skeleton rows={6} /> : <ReportMarkdown markdown={data} />;
  }
  return (
    <PageLayout sidebar={sidebar}>
      <h1 className="page-title" data-tour="report">Morning report <span className="muted num">{shown}</span></h1>
      {body}
    </PageLayout>
  );
}
