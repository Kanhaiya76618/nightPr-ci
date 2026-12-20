import { Component, Suspense, lazy, useMemo, useState, type ReactNode } from "react";
import { Glim2DBody } from "./Glim2D.js";
import { segmentLabel, type Bubble, type GuideState } from "./guideState.js";
import { ANIMATION_KEY, chooseRenderer } from "./render-policy.js";

/** Can this browser make a WebGL context? (Checked once; a lost context later falls back to 2D too.) */
function detectWebGL(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return (canvas.getContext("webgl2") ?? canvas.getContext("webgl")) !== null;
  } catch {
    return false;
  }
}

function prefersReducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function animationOff(): boolean {
  return localStorage.getItem(ANIMATION_KEY) === "off";
}

/** three.js and fiber load only when the 3D body is shown: their own chunk. */
const Glim3D = lazy(() => import("./Glim3D.js"));

/** A 3D failure (a driver bug, a lost context) falls back to the 2D body instead of breaking the page. */
class Fallback extends Component<{ readonly fallback: ReactNode; readonly children: ReactNode }, { readonly failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function BubbleView({ bubble }: { readonly bubble: Bubble }) {
  let source: ReactNode = null;
  if (bubble.sourceLabel !== undefined) {
    source = bubble.sourceUrl === undefined
      ? <small>source: {bubble.sourceLabel}</small>
      : <a href={bubble.sourceUrl} target="_blank" rel="noreferrer">source: {bubble.sourceLabel}</a>;
  }
  return (
    <div className="glim-bubble" role="note">
      <p>{bubble.text}</p>
      {source}
    </div>
  );
}

/**
 * Glim on every page (docs/architecture.md §20): a button whose bubble is only ever a narration event with its
 * source link, mirrored in an aria-live region, and the segment meaning in text. The body is 3D when the browser
 * has WebGL, no reduced motion is asked for and animation is on; otherwise the 2D SVG.
 */
export function Glim({ state }: { readonly state: GuideState }) {
  const [open, setOpen] = useState(false);
  const [off, setOff] = useState(animationOff);
  const [lost, setLost] = useState(false);
  const capable = useMemo(() => ({ webgl: detectWebGL(), reducedMotion: prefersReducedMotion() }), []);
  const mode = lost ? "2d" : chooseRenderer({ ...capable, animationOff: off });
  const flat = <Glim2DBody state={state} />;
  const toggle = (): void => {
    localStorage.setItem(ANIMATION_KEY, off ? "on" : "off");
    setOff(!off);
  };
  const bubble = state.bubble;
  return (
    <div className="glim" data-tour="glim">
      {open && bubble !== undefined ? <BubbleView bubble={bubble} /> : null}
      <button type="button" className="glim-button" aria-label="Glim, the guide: what is the crew doing?" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {mode === "3d" ? (
          <Fallback fallback={flat}>
            <Suspense fallback={flat}>
              <Glim3D state={state} onContextLost={() => setLost(true)} />
            </Suspense>
          </Fallback>
        ) : flat}
      </button>
      {capable.webgl && !capable.reducedMotion ? (
        <button type="button" className="glim-toggle" onClick={toggle}>{off ? "Animate Glim" : "Stop animation"}</button>
      ) : null}
      <div className="sr-only" aria-live="polite">
        {bubble === undefined ? "" : `${bubble.text}${bubble.sourceLabel === undefined ? "" : ` (source: ${bubble.sourceLabel})`}`}
      </div>
      <ul className="sr-only">
        {state.segments.map((glow, i) => <li key={i}>{segmentLabel(i, glow)}</li>)}
      </ul>
    </div>
  );
}
