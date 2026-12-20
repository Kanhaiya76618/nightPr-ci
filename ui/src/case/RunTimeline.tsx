import { STAGE_NAMES } from "../guide/guideState.js";
import { GlimSpeech, GlimTrack } from "../guide/Glim.js";
import { glimPose, type GlimBubble } from "../guide/glim-pose.js";
import { LEGEND_ORDER, STATUS_META, stageCell, titleCase } from "../stage-cell.js";

export interface TimelineStage {
  readonly stage: string;
  readonly status: string;
  readonly why: string;
  readonly durationMs?: number;
}

export interface RunTimelineProps {
  readonly stages: readonly TimelineStage[];
  readonly selected: string;
  readonly onSelect: (stage: string) => void;
  readonly reducedMotion: boolean;
  /** Where Glim stood on the last render of this case (undefined on the first). */
  readonly previousAt: number | undefined;
  readonly bubble: GlimBubble | undefined;
  readonly onBubble: (stage: string) => void;
  readonly glimHidden?: boolean;
  readonly asleep?: boolean;
}

const PASSED = new Set(["done", "skipped"]);

/** How many stages from Trigger on have passed: the line is green up to there. */
function leadingPassed(statuses: readonly string[]): number {
  const first = statuses.findIndex((s) => !PASSED.has(s));
  return first < 0 ? statuses.length : first;
}

export function Legend() {
  return (
    <ul className="legend" aria-label="Legend">
      {LEGEND_ORDER.map((s) => <li key={s}><span className={`chip-dot chip-${s}`} aria-hidden="true">{STATUS_META[s].icon}</span> {STATUS_META[s].legend}</li>)}
    </ul>
  );
}

function Node({ s, i, at, passed, selected, onSelect }: { readonly s: TimelineStage; readonly i: number; readonly at: number; readonly passed: number; readonly selected: boolean; readonly onSelect: (stage: string) => void }) {
  const c = stageCell(s.stage, s.status, s.durationMs);
  const classes = ["tl-step", `tl-${c.status}`, i === at ? "tl-current" : "", i > at ? "tl-later" : "", i > 0 && i <= passed ? "tl-line-done" : ""]
    .filter((x) => x !== "").join(" ");
  return (
    <li className={classes}>
      <button type="button" className="tl-node" aria-pressed={selected} aria-label={c.title} onClick={() => onSelect(s.stage)}>
        <span aria-hidden="true">{c.icon}</span>
      </button>
      <div className="tl-card">
        <span className="tl-name">{titleCase(s.stage)}</span>
        <span className="tl-label">{c.label}</span>
        <span className="tl-time num">{c.duration}</span>
      </div>
    </li>
  );
}

/** Seven round nodes joined by a line that fills green as stages pass; Glim stands on the current node. */
export function RunTimeline(p: RunTimelineProps) {
  const statuses = p.stages.map((s) => s.status);
  const pose = glimPose(statuses, p.previousAt, p.reducedMotion);
  const passed = leadingPassed(statuses);
  return (
    <section className="timeline" aria-label="Run timeline" data-tour="pipeline">
      {p.glimHidden === true || p.bubble === undefined ? null : <GlimSpeech bubble={p.bubble} onBubble={p.onBubble} />}
      <ol className={p.glimHidden === true ? "tl-nodes" : "tl-nodes tl-with-glim"}>
        {p.glimHidden === true ? null : <GlimTrack pose={pose} stageName={STAGE_NAMES[pose.at] ?? "trigger"} {...(p.asleep === undefined ? {} : { asleep: p.asleep })} />}
        {p.stages.map((s, i) => <Node key={s.stage} s={s} i={i} at={pose.at} passed={passed} selected={s.stage === p.selected} onSelect={p.onSelect} />)}
      </ol>
      <Legend />
    </section>
  );
}
