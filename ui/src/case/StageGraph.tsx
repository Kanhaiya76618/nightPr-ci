import { STAGE_NAMES } from "../guide/guideState.js";
import { GlimTrack } from "../guide/Glim.js";
import { glimPose } from "../guide/glim-pose.js";
import { stageCell, titleCase } from "../stage-cell.js";

export interface GraphStage {
  readonly stage: string;
  readonly status: string;
  readonly why: string;
  readonly durationMs?: number;
}

export interface StageGraphProps {
  readonly stages: readonly GraphStage[];
  readonly selected: string;
  readonly hrefFor: (stage: string) => string;
  readonly reducedMotion: boolean;
  /** Where Glim stood on the last render of this case (undefined on the first). */
  readonly previousAt: number | undefined;
  readonly asleep?: boolean;
  /** The case's status: Glim jumps for joy only for a case that was fixed. */
  readonly caseStatus?: string;
}

/**
 * The compact stage graph: one row of small boxes (icon, name, duration) joined by thin lines, Glim small on the
 * current box. No legend: each box's tooltip says its status and why.
 */
export function StageGraph(p: StageGraphProps) {
  const pose = glimPose(p.stages.map((s) => s.status), p.previousAt, p.reducedMotion, p.caseStatus);
  return (
    <section className="graph" aria-label="Stage graph" data-tour="pipeline">
      <GlimTrack pose={pose} stageName={STAGE_NAMES[pose.at] ?? "trigger"} count={p.stages.length} {...(p.asleep === undefined ? {} : { asleep: p.asleep })} />
      <ol className="graph-row">
        {p.stages.map((s) => {
          const c = stageCell(s.stage, s.status, s.durationMs);
          const tip = s.why === "" ? c.label : `${c.label}: ${s.why}`;
          return (
            <li key={s.stage} className={`graph-step graph-${c.status}`}>
              <a className={c.pulse ? "graph-box pulse" : "graph-box"} href={p.hrefFor(s.stage)} title={tip} aria-label={`${titleCase(s.stage)}: ${tip}`} aria-current={s.stage === p.selected ? "true" : undefined}>
                <span className="graph-icon" aria-hidden="true">{c.icon}</span>
                <span className="graph-name">{titleCase(s.stage)}</span>
                <span className="graph-time num">{c.duration === "—" ? "" : c.duration}</span>
              </a>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
