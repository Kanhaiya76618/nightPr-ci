import type { CaseDetail, Narration } from "../api.js";
import type { LogLine, LogSource } from "../log-model.js";
import { STATUS_META, formatDuration, stageCell, titleCase, type StageStatus } from "../stage-cell.js";
import { EmptyState, type EmptyAction } from "../ui/EmptyState.js";

/** The big result line of a case, from what its stages said (never written by the UI). */
export function resultHeadline(c: Pick<CaseDetail, "status" | "stages">): { readonly text: string; readonly status: string } {
  const why = (stage: string): string => c.stages.find((s) => s.stage === stage)?.why ?? "";
  const stuck = c.stages.find((s) => s.status === "needs_person" || s.status === "failed");
  if (stuck !== undefined) {
    const lead = stuck.status === "failed" ? `Failed at ${titleCase(stuck.stage)}` : `Needs you at ${titleCase(stuck.stage)}`;
    return { text: stuck.why === "" ? lead : `${lead}: ${stuck.why}`, status: stuck.status };
  }
  const reproduced = why("reproduce");
  if (reproduced !== "") {
    return { text: `Reproduced: ${reproduced}`, status: c.status };
  }
  const latest = [...c.stages].reverse().find((s) => s.why !== "");
  return latest === undefined ? { text: "Waiting for the first stage to report.", status: c.status } : { text: `${titleCase(latest.stage)}: ${latest.why}`, status: c.status };
}

export function SourceLink({ source }: { readonly source: LogSource | undefined }) {
  if (source === undefined) {
    return null;
  }
  const label = `${source.type}: ${source.ref}`;
  return source.url === undefined
    ? <small className="source">{label}</small>
    : <a className="source" href={source.url} target="_blank" rel="noreferrer">{label}</a>;
}

/** Narrated steps: what, why and the source each one acted on. */
export function NarrationList({ items, tour }: { readonly items: readonly Narration[]; readonly tour?: string }) {
  return (
    <ol className="theatre" data-tour={tour}>
      {items.map((n, i) => (
        <li key={`${n.ts}-${i}`}>
          <time className="num">{n.ts.slice(11, 19)}</time> <strong>{n.agent}</strong> {n.what}
          {n.why === undefined || n.why === "" ? null : <span className="why"> because {n.why}</span>} <SourceLink source={n.source} />
        </li>
      ))}
    </ol>
  );
}

export function NarrationPanel({ title, items, empty, action }: { readonly title: string; readonly items: readonly Narration[]; readonly empty: string; readonly action?: EmptyAction }) {
  return (
    <section>
      <h2>{title}</h2>
      {items.length === 0 ? <EmptyState text={empty} {...(action === undefined ? {} : { action })} /> : <NarrationList items={items} />}
    </section>
  );
}

/** Night-log lines as a console, oldest first. */
export function ConsoleLog({ lines }: { readonly lines: readonly LogLine[] }) {
  if (lines.length === 0) {
    return <p className="muted">No log lines for this yet.</p>;
  }
  return (
    <pre className="console" tabIndex={0} aria-label="Console output">
      {lines.map((l) => `${l.ts.slice(11, 23)}  ${l.agent.padEnd(12)} ${(l.step ?? l.stage ?? "").padEnd(16)} ${l.event}${l.detail === "" ? "" : `  ${l.detail}`}`).join("\n")}
    </pre>
  );
}

export interface GraphStage {
  readonly stage: string;
  readonly status: string;
  readonly durationMs?: number;
}

/** Trigger → … → Deliver, each node a button showing icon, label and duration; a legend under it. */
export function PipelineGraph({ stages, selected, onSelect }: { readonly stages: readonly GraphStage[]; readonly selected: string; readonly onSelect: (stage: string) => void }) {
  return (
    <section id="pipeline" className="pipeline-graph" aria-label="Pipeline graph">
      <ol className="pipeline-nodes" data-tour="pipeline">
        {stages.map((s, i) => {
          const c = stageCell(s.stage, s.status, s.durationMs);
          return (
            <li key={s.stage} className="pipeline-step">
              {i > 0 ? <span className="pipeline-edge" aria-hidden="true" /> : null}
              <button type="button" className={`node node-${c.status}${c.pulse ? " pulse" : ""}`} aria-pressed={s.stage === selected} title={c.title} onClick={() => onSelect(s.stage)}>
                <span className="node-icon" aria-hidden="true">{c.icon}</span>
                <span className="node-name">{titleCase(s.stage)}</span>
                <span className="node-meta">{c.label} · <span className="num">{c.duration}</span></span>
              </button>
            </li>
          );
        })}
      </ol>
      <Legend />
    </section>
  );
}

export function Legend() {
  const order: readonly StageStatus[] = ["done", "running", "needs_person", "failed", "skipped", "pending"];
  return (
    <ul className="legend" aria-label="Legend">
      {order.map((s) => <li key={s}><span className={`dot dot-${s}`} aria-hidden="true">{STATUS_META[s].icon}</span> {STATUS_META[s].label}</li>)}
    </ul>
  );
}

/** The selected stage: why, its evidence (narration with sources) and a collapsible console. */
export function StagePanel(p: { readonly stage: string; readonly status: string; readonly why: string; readonly durationMs?: number; readonly narration: readonly Narration[]; readonly lines: readonly LogLine[] }) {
  return (
    <section className="stage-panel" aria-labelledby="stage-panel-title">
      <h2 id="stage-panel-title">{titleCase(p.stage)} <span className="muted num">{formatDuration(p.durationMs)}</span></h2>
      <h3>Why</h3>
      <p>{p.why === "" ? <span className="muted">This stage has not said why yet.</span> : p.why}</p>
      <h3>Evidence</h3>
      {p.narration.length === 0 ? <p className="muted">No evidence recorded for this stage yet.</p> : <NarrationList items={p.narration} />}
      <details className="console-box">
        <summary>Console ({p.lines.length} lines)</summary>
        <ConsoleLog lines={p.lines} />
      </details>
    </section>
  );
}
