import { useContext, type CSSProperties, type ReactNode } from "react";
import { GlimContext } from "./glim-context.js";
import type { GlimAction, GlimBubble, GlimHolding, GlimPose, GlimPoseName } from "./glim-pose.js";

/** Glim's height on the run timeline, in empty states and on the corner ledge. */
export const GLIM_TIMELINE_PX = 36;
export const GLIM_EMPTY_PX = 72;

const title = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;

export { GLIM_POSES } from "./glim-pose.js";
export type { GlimHolding, GlimPoseName } from "./glim-pose.js";

interface PoseSpec {
  /** Seated: the body sits 8 units lower and the legs point forward. */
  readonly seated: boolean;
  /** Arm angles in degrees from hanging down (left arm positive = outward, right arm negative = outward). */
  readonly left: number;
  readonly right: number;
  /** Body tilt (lean-back). */
  readonly tilt: number;
  readonly holding: GlimHolding;
}

const POSES: Readonly<Record<GlimPoseName, PoseSpec>> = {
  stand: { seated: false, left: 8, right: -8, tilt: 0, holding: "lantern" },
  hop: { seated: false, left: 45, right: -45, tilt: 0, holding: "lantern" },
  sit: { seated: true, left: 8, right: -8, tilt: 0, holding: "none" },
  type: { seated: true, left: -25, right: 25, tilt: 0, holding: "none" },
  sip: { seated: true, left: 8, right: -8, tilt: 0, holding: "mug" },
  wave: { seated: false, left: 160, right: -8, tilt: 0, holding: "lantern" },
  cheer: { seated: true, left: 8, right: -160, tilt: 0, holding: "none" },
  "lean-back": { seated: true, left: 20, right: -20, tilt: -10, holding: "none" },
  stretch: { seated: true, left: 170, right: -170, tilt: 0, holding: "report" },
};

const ARM_LENGTH = 12;

/** Where a hand ends up for a shoulder and an angle (0 = hanging down). */
function hand(sx: number, sy: number, deg: number): { x: number; y: number } {
  const r = (deg * Math.PI) / 180;
  return { x: sx - ARM_LENGTH * Math.sin(r), y: sy + ARM_LENGTH * Math.cos(r) };
}

function Held({ holding, x, y }: { readonly holding: GlimHolding; readonly x: number; readonly y: number }) {
  switch (holding) {
    case "lantern":
      return <g transform={`translate(${x - 4.5} ${y})`}><rect className="g-lantern-frame" width="9" height="10" rx="1" /><rect className="g-lantern" x="2.5" y="2.5" width="4" height="5" /></g>;
    case "mug":
      return <g transform={`translate(${x - 4} ${y - 4})`}><rect className="g-mug" width="8" height="8" rx="1" /></g>;
    case "sign":
      return <g transform={`translate(${x - 8} ${y - 14})`}><rect className="g-sign-board" width="16" height="13" rx="1" /><rect className="g-sign-mark" x="6.5" y="2.5" width="3" height="5" /><rect className="g-sign-mark" x="6.5" y="9" width="3" height="2" /></g>;
    case "report":
      return <g transform={`translate(${x - 6} ${y - 14})`}><rect className="g-report" width="12" height="14" rx="1" /><rect className="g-report-line" x="2" y="3" width="8" height="1.5" /><rect className="g-report-line" x="2" y="7" width="6" height="1.5" /></g>;
    default:
      return null;
  }
}

function Arm({ sx, sy, deg, className }: { readonly sx: number; readonly sy: number; readonly deg: number; readonly className: string }) {
  return <rect className={className} x={sx - 2.5} y={sy} width="5" height={ARM_LENGTH} rx="1" transform={`rotate(${deg} ${sx} ${sy})`} />;
}

/**
 * Glim's parts, drawn in a 56×64 box: a charcoal cube body, one wide visor with two square lantern-yellow eyes, block
 * arms and legs, and what it holds. Every pose is the same parts placed differently; there is no second drawing.
 */
export function GlimParts({ pose, holding, asleep = false }: { readonly pose: GlimPoseName; readonly holding?: GlimHolding; readonly asleep?: boolean }) {
  const p = POSES[pose];
  const dy = p.seated ? 8 : 0;
  const held = holding ?? p.holding;
  const left = { sx: 13, sy: 36 + dy };
  const right = { sx: 45, sy: 36 + dy };
  const r = hand(right.sx, right.sy, p.right);
  const legs: ReactNode = p.seated
    ? <><rect className="g-leg" x="15" y="54" width="10" height="7" rx="1" /><rect className="g-leg" x="31" y="54" width="10" height="7" rx="1" /></>
    : <><rect className="g-leg" x="18" y="53" width="8" height="10" rx="1" /><rect className="g-leg" x="31" y="53" width="8" height="10" rx="1" /></>;
  return (
    <g className={`g-pose-${pose}`}>
      {legs}
      <g transform={p.tilt === 0 ? undefined : `rotate(${p.tilt} 29 ${54 + dy})`}>
        <rect className="g-body" x="12" y={20 + dy} width="34" height="34" rx="4" />
        <rect className="g-visor" x="15" y={25 + dy} width="28" height="11" rx="2" />
        <g className="g-eyes">
          <rect className="g-eye" x="20" y={28 + dy} width="5" height={asleep ? 1.5 : 5} />
          <rect className="g-eye" x="33" y={28 + dy} width="5" height={asleep ? 1.5 : 5} />
        </g>
      </g>
      <g className="g-arm-l-group"><Arm {...left} deg={p.left} className="g-arm g-arm-l" /></g>
      <g className="g-arm-r-group">
        <Arm {...right} deg={p.right} className="g-arm g-arm-r" />
        <Held holding={held} x={r.x} y={r.y} />
      </g>
    </g>
  );
}

export interface GlimFigureProps {
  readonly pose: GlimPoseName;
  readonly holding?: GlimHolding;
  readonly asleep?: boolean;
  readonly size?: number;
}

/** Glim as its own small SVG (timeline, empty states, the browser panel, the tour). */
export function GlimFigure({ pose, holding, asleep, size = GLIM_TIMELINE_PX }: GlimFigureProps) {
  return (
    <svg className="glim-svg" viewBox="0 0 56 64" width={Math.round((size * 56) / 64)} height={size} aria-hidden="true" focusable="false">
      <GlimParts pose={pose} {...(holding === undefined ? {} : { holding })} {...(asleep === undefined ? {} : { asleep })} />
    </svg>
  );
}

/** The figure for a timeline action: failed sits with a red sign, needs-you waves, done cheers. */
export function figureFor(action: GlimAction, hop = false): Pick<GlimFigureProps, "pose" | "holding"> {
  if (hop) {
    return { pose: "hop" };
  }
  switch (action) {
    case "sign":
      return { pose: "sit", holding: "sign" };
    case "wave":
      return { pose: "wave" };
    case "jump":
      return { pose: "cheer" };
    case "sit":
      return { pose: "sit" };
    default:
      return { pose: "stand" };
  }
}

/** Glim's speech bubble: its own row above the stage graph, so it never covers a box or a button. Click opens the stage. */
export function GlimSpeech({ bubble, onBubble }: { readonly bubble: GlimBubble; readonly onBubble: (stage: string) => void }) {
  return (
    <div className="speech-row" aria-live="polite">
      <button type="button" className="speech" onClick={() => onBubble(bubble.stage)}>
        {bubble.text} <span className="speech-open">Open {title(bubble.stage)} ›</span>
      </button>
    </div>
  );
}

/**
 * The track above the stage graph where Glim stands on the current box. It hops along the track (CSS, ~400 ms) on a
 * change. "Hide Glim" removes it.
 */
export function GlimTrack({ pose, stageName, asleep, count = 7 }: { readonly pose: GlimPose; readonly stageName: string; readonly asleep?: boolean; readonly count?: number }) {
  const { hidden } = useContext(GlimContext);
  if (hidden) {
    return null;
  }
  const style = { "--glim-at": pose.at, "--glim-from": pose.from, "--glim-n": count } as CSSProperties;
  const classes = ["glim", `glim-${pose.action}`, pose.hop ? "glim-hop" : "", pose.motion ? "" : "glim-still"].filter((c) => c !== "").join(" ");
  return (
    <div className="glim-track" style={style}>
      <div key={`${pose.from}-${pose.at}-${pose.action}`} className={classes} role="img" aria-label={`Glim is at ${title(stageName)}`}>
        <GlimFigure {...figureFor(pose.action, pose.hop)} {...(asleep === undefined ? {} : { asleep })} />
      </div>
    </div>
  );
}
