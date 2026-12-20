import type { Narration } from "../api.js";
import type { LogLine } from "../log-model.js";
import { ConsoleLog, SourceLink } from "../pages/case-panels.js";
import { formatDuration, titleCase } from "../stage-cell.js";
import { Status } from "../status.js";

export interface StagePanelProps {
  readonly stage: string;
  readonly status: string;
  readonly why: string;
  readonly durationMs?: number;
  readonly narration: readonly Narration[];
  readonly lines: readonly LogLine[];
}

/** The selected stage: name and chip, what happened in plain words, evidence bullets, a collapsible console. */
export function StagePanel(p: StagePanelProps) {
  const evidence = p.narration.filter((n) => n.what !== undefined && n.what !== "");
  return (
    <section className="stage-panel" aria-labelledby="stage-panel-title">
      <h3 id="stage-panel-title" className="stage-panel-title">
        {titleCase(p.stage)} <Status status={p.status} /> <span className="muted num">{formatDuration(p.durationMs)}</span>
      </h3>
      <h4>What happened</h4>
      <p>{p.why === "" ? <span className="muted">This stage has not reported yet.</span> : p.why}</p>
      <h4>Evidence</h4>
      {evidence.length === 0 ? <p className="muted">No evidence recorded for this stage yet.</p> : (
        <ul className="evidence">
          {evidence.map((n, i) => (
            <li key={`${n.ts}-${i}`}>{n.what}{n.why === undefined || n.why === "" ? "" : `: ${n.why}`} <SourceLink source={n.source} /></li>
          ))}
        </ul>
      )}
      <details className="console-box">
        <summary>Console ({p.lines.length} lines)</summary>
        <ConsoleLog lines={p.lines} />
      </details>
    </section>
  );
}
