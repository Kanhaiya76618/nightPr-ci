import { useContext, type CSSProperties } from "react";
import { GlimContext } from "./glim-context.js";
import type { GlimBubble, GlimPose } from "./glim-pose.js";

/** Glim's height on the run timeline, in empty states and on the corner ledge. */
export const GLIM_TIMELINE_PX = 56;
export const GLIM_EMPTY_PX = 72;

const title = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;

/** The arms: one holds the lantern; the other hangs, waves (needs you) or holds up a red sign (failed). */
function Arms({ action, dy }: { readonly action: GlimPose["action"]; readonly dy: number }) {
  return (
    <>
      <rect className="g-arm" x="45" y={34 + dy} width="5" height="10" rx="1" />
      <rect className="g-lantern-frame" x="43" y={44 + dy} width="9" height="10" rx="1" />
      <rect className="g-lantern" x="45.5" y={46.5 + dy} width="4" height="5" />
      {action === "wave" ? <rect className="g-arm g-wave" x="6" y="10" width="5" height="15" rx="1" /> : null}
      {action === "sign" ? (
        <g>
          <rect className="g-arm" x="6" y={20} width="5" height="16" rx="1" />
          <rect className="g-sign-board" x="0" y="6" width="17" height="14" rx="1" />
          <rect className="g-sign-mark" x="7" y="8.5" width="3" height="6" />
          <rect className="g-sign-mark" x="7" y="16" width="3" height="2" />
        </g>
      ) : null}
      {action === "stand" || action === "jump" || action === "sit" ? <rect className="g-arm" x="6" y={34 + dy} width="5" height="10" rx="1" /> : null}
    </>
  );
}

/** Glim: a charcoal cube with one wide visor, two square lantern-yellow eyes, stubby block legs and a lantern. */
export function GlimFigure({ action, asleep = false, size = GLIM_TIMELINE_PX }: { readonly action: GlimPose["action"]; readonly asleep?: boolean; readonly size?: number }) {
  const dy = action === "sign" || action === "sit" ? 8 : 0;
  const eye = asleep ? 1.5 : 5;
  return (
    <svg className="glim-svg" viewBox="0 0 56 64" width={Math.round((size * 56) / 64)} height={size} aria-hidden="true" focusable="false">
      {dy > 0 ? null : <><rect className="g-leg" x="18" y="53" width="8" height="10" rx="1" /><rect className="g-leg" x="31" y="53" width="8" height="10" rx="1" /></>}
      <rect className="g-body" x="12" y={20 + dy} width="34" height="34" rx="4" />
      <rect className="g-visor" x="15" y={25 + dy} width="28" height="11" rx="2" />
      <rect className="g-eye" x="20" y={28 + dy} width="5" height={eye} />
      <rect className="g-eye" x="33" y={28 + dy} width="5" height={eye} />
      <Arms action={action} dy={dy} />
    </svg>
  );
}

/**
 * No case open: Glim sits on a small ledge at the bottom right, in its own row under the view (so it never covers
 * content), with the crew status in plain words as its bubble.
 */
export function GlimLedge({ text }: { readonly text: string }) {
  const { hidden } = useContext(GlimContext);
  if (hidden) {
    return null;
  }
  return (
    <aside className="glim-ledge" aria-label="Glim">
      <p className="speech speech-ledge" aria-live="polite">{text}</p>
      <div className="glim-seat">
        <GlimFigure action="sit" size={GLIM_EMPTY_PX} />
        <div className="g-ledge" />
      </div>
    </aside>
  );
}

/** Glim's speech bubble: its own row above the timeline, so it never covers a node or a button. Click opens the stage. */
export function GlimSpeech({ bubble, onBubble }: { readonly bubble: GlimBubble; readonly onBubble: (stage: string) => void }) {
  return (
    <>
      <button type="button" className="speech" onClick={() => onBubble(bubble.stage)}>
        {bubble.text} <span className="speech-open">Open {title(bubble.stage)} ›</span>
      </button>
      <div className="sr-only" aria-live="polite">{bubble.text}</div>
    </>
  );
}

/**
 * The track inside the timeline's node grid where Glim stands on the current node: above the nodes when the
 * timeline is horizontal, beside them when it is vertical. It hops along the track (CSS, ~400 ms) on a change.
 */
export function GlimTrack({ pose, stageName, asleep }: { readonly pose: GlimPose; readonly stageName: string; readonly asleep?: boolean }) {
  const style = { "--glim-at": pose.at, "--glim-from": pose.from } as CSSProperties;
  const classes = ["glim", `glim-${pose.action}`, pose.hop ? "glim-hop" : "", pose.motion ? "" : "glim-still"].filter((c) => c !== "").join(" ");
  return (
    <li className="glim-track" style={style}>
      <div key={`${pose.from}-${pose.at}-${pose.action}`} className={classes} role="img" aria-label={`Glim is at ${title(stageName)}`}>
        <GlimFigure action={pose.action} {...(asleep === undefined ? {} : { asleep })} />
      </div>
    </li>
  );
}
