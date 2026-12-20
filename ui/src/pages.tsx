import { useEffect, useState } from "react";
import { api, type CaseDetail, type CaseRow, type Narration } from "./api.js";
import { STAGE_NAMES } from "./guide/guideState.js";
import { Status } from "./status.js";
import { Player } from "./theatre/ReplayPlayer.js";

const title = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;

/** Load once per key change; errors are shown, never swallowed. */
function useLoad<T>(load: () => Promise<T>, key: string): { data?: T; error?: string } {
  const [state, setState] = useState<{ data?: T; error?: string }>({});
  useEffect(() => {
    let live = true;
    load().then((data) => live && setState({ data }), (e: unknown) => live && setState({ error: String(e) }));
    return () => {
      live = false;
    };
  }, [key]);
  return state;
}

export function Dashboard({ ws, tick }: { readonly ws: string; readonly tick: number }) {
  const { data, error } = useLoad(() => api.cases(ws), `${ws}:${tick}`);
  if (error !== undefined) {
    return <p role="alert">Could not load cases: {error}</p>;
  }
  return (
    <section data-tour="queue">
      <h2>Cases</h2>
      <p data-tour="needs-you">⚠️ Needs you: {(data ?? []).filter((c) => c.status === "needs_person").length}</p>
      <table>
        <thead><tr><th>Status</th><th>Case</th><th>Stage</th><th>Night</th><th>PR</th></tr></thead>
        <tbody>
          {(data ?? []).map((c: CaseRow) => (
            <tr key={c.caseId}>
              <td><Status status={c.status} /></td>
              <td><a href={`#/${ws}/case/${c.caseId}`}>{c.title}</a> <code>{c.caseId}</code>{c.resumed ? " 🔁 resumed" : ""}</td>
              <td>{c.stage ?? ""}</td>
              <td>{c.night}</td>
              <td>{c.prNumber === null ? "" : `#${c.prNumber}`}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {data?.length === 0 ? <p>No cases yet tonight.</p> : null}
    </section>
  );
}

/** Stage View: rows are cases, columns the seven stages. */
export function StageView({ ws, tick }: { readonly ws: string; readonly tick: number }) {
  const { data } = useLoad(async () => Promise.all((await api.cases(ws)).map((c) => api.case(ws, c.caseId))), `${ws}:${tick}`);
  return (
    <section>
      <h2>Stage View</h2>
      <table className="stage-grid">
        <thead><tr><th>Case</th>{STAGE_NAMES.map((s) => <th key={s}>{title(s)}</th>)}</tr></thead>
        <tbody>
          {(data ?? []).map((c: CaseDetail) => (
            <tr key={c.caseId}>
              <td><a href={`#/${ws}/case/${c.caseId}`}>{c.caseId}</a></td>
              {c.stages.map((s) => <td key={s.stage} title={s.why}><Status status={s.status} /></td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function SourceLink({ n }: { readonly n: Narration }) {
  const src = n.source;
  if (src === undefined) {
    return null;
  }
  const label = `${src.type}: ${src.ref}`;
  return src.url === undefined ? <small className="source">{label}</small> : <a className="source" href={src.url} target="_blank" rel="noreferrer">{label}</a>;
}

/** Night Theatre, text view: each narrated step with what, why and a link to its source. */
export function Theatre({ narration }: { readonly narration: readonly Narration[] }) {
  return (
    <ol className="theatre">
      {narration.map((n, i) => (
        <li key={`${n.ts}-${i}`}>
          <time>{n.ts.slice(11, 19)}</time> <strong>{n.agent}</strong> {n.what}
          {n.why === undefined || n.why === "" ? null : <span className="why"> because {n.why}</span>} <SourceLink n={n} />
        </li>
      ))}
    </ol>
  );
}

export function CasePage({ ws, id, tick }: { readonly ws: string; readonly id: string; readonly tick: number }) {
  const { data, error } = useLoad(() => api.case(ws, id), `${ws}:${id}:${tick}`);
  if (error !== undefined) {
    return <p role="alert">Could not load case {id}: {error}</p>;
  }
  if (data === undefined) {
    return <p>Loading…</p>;
  }
  return (
    <section>
      <h2>{data.title} <Status status={data.status} /></h2>
      <p className="meta">case <code>{data.caseId}</code> · night {data.night}{data.prNumber === null ? "" : ` · PR #${data.prNumber}`}</p>
      {data.resumed ? <p className="banner">🔁 Resumed after a restart: finished stages and steps were not run again.</p> : null}
      <ol className="pipeline" data-tour="pipeline">
        {data.stages.map((s, i) => (
          <li key={s.stage}>
            <span>{i + 1}. {title(s.stage)}</span> <Status status={s.status} />
            {s.why === "" ? null : <p className="why">{s.why}</p>}
          </li>
        ))}
      </ol>
      <h3>Night Theatre</h3>
      <div className="theatre-columns" data-tour="theatre">
        <Theatre narration={data.narration} />
        <div>
          <h4>Replay</h4>
          <Player narration={data.narration} frames={data.frames ?? []} />
        </div>
      </div>
    </section>
  );
}
