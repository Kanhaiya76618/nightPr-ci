import { useContext, useEffect, useId, useRef, useState } from "react";
import { GLIM_EMPTY_PX, GlimFigure, GlimParts } from "./Glim.js";
import { GlimContext } from "./glim-context.js";
import { deskMood, deskMotion, type DeskMood, type DeskMotion } from "./glim-pose.js";

/** The logo's crescent (ui/src/ui/Logo.tsx), reused for the desk lamp and the moon in the window. */
const CRESCENT = "M14.56 3.08A13 13 0 1 0 28.3 20.24A11 11 0 0 1 14.56 3.08Z";

function Window({ sky }: { readonly sky: DeskMood["window"] }) {
  return (
    <g>
      <rect className="d-frame" x="10" y="8" width="50" height="38" rx="2" />
      <rect className={`d-sky d-sky-${sky}`} x="13" y="11" width="44" height="32" />
      {sky === "night" ? <path className="d-moon" d={CRESCENT} transform="translate(36 15) scale(0.6)" /> : null}
      {sky === "sunrise" ? <><rect className="d-dawn" x="13" y="31" width="44" height="12" /><circle className="d-sun" cx="35" cy="43" r="8" /></> : null}
      {sky === "day" ? <circle className="d-sun" cx="46" cy="20" r="4" /> : null}
      <rect className="d-frame" x="34" y="11" width="2" height="32" />
    </g>
  );
}

/** A wall clock showing the real local time. */
function Clock({ now }: { readonly now: Date }) {
  const m = now.getMinutes();
  const h = (now.getHours() % 12) + m / 60;
  return (
    <g>
      <circle className="d-clock" cx="152" cy="22" r="11" />
      <rect className="d-hand" x="151.25" y="15" width="1.5" height="7" rx="0.75" transform={`rotate(${h * 30} 152 22)`} />
      <rect className="d-hand" x="151.5" y="13" width="1" height="9" rx="0.5" transform={`rotate(${m * 6} 152 22)`} />
    </g>
  );
}

function Laptop({ mood, clip }: { readonly mood: DeskMood; readonly clip: string }) {
  if (mood.laptop === "closed") {
    return <g><rect className="d-laptop" x="92" y="78" width="40" height="4" rx="1" /><rect className="d-laptop" x="95" y="75" width="34" height="3" rx="1" /></g>;
  }
  return (
    <g>
      <rect className="d-laptop" x="95" y="54" width="34" height="25" rx="2" />
      <rect className="d-screen" x="97" y="56" width="30" height="21" />
      <clipPath id={clip}><rect x="97" y="56" width="30" height="21" /></clipPath>
      {mood.screen === "code" ? (
        <g clipPath={`url(#${clip})`}>
          <g className="d-code">
            {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => <rect key={i} className="d-code-line" x={99 + (i % 3) * 2} y={58 + i * 4} width={12 + ((i * 7) % 12)} height="1.5" />)}
          </g>
          <text className="d-screen-text" x="112" y="75" textAnchor="middle">{mood.screenText}</text>
        </g>
      ) : null}
      {mood.screen === "alert" ? <text className="d-alert" x="112" y="72" textAnchor="middle">!</text> : null}
      <rect className="d-laptop" x="92" y="78" width="40" height="4" rx="1" />
    </g>
  );
}

function Lamp({ lamp }: { readonly lamp: DeskMood["lamp"] }) {
  return (
    <g className={`d-lamp-${lamp}`}>
      <polygon className="d-light" points="150,58 140,82 166,82" />
      <rect className="d-stem" x="155" y="56" width="2" height="26" />
      <rect className="d-stem" x="150" y="80" width="12" height="2" />
      <path className="d-lamp-head" d={CRESCENT} transform="translate(144 44) scale(0.5)" />
    </g>
  );
}

function Mug() {
  return (
    <g>
      <path className="d-steam" d="M139 66c-2-3 2-5 0-8" />
      <path className="d-steam d-steam-2" d="M143 66c-2-3 2-5 0-8" />
      <path className="d-steam d-steam-3" d="M147 66c-2-3 2-5 0-8" />
      <rect className="d-mug" x="138" y="70" width="10" height="11" rx="1" />
      <rect className="d-mug" x="147" y="73" width="3" height="5" rx="1" />
    </g>
  );
}

export interface GlimDeskViewProps {
  readonly mood: DeskMood;
  readonly motion: DeskMotion;
  readonly now: Date;
  readonly reportHref: string;
  readonly size?: "full" | "small";
  /** A different bubble line (the corner shows the crew status). */
  readonly say?: string;
}

/**
 * Glim's night desk: Glim on a blocky chair at a desk with a laptop, a mug of coffee, the crescent lamp, a window and a
 * clock with the real time. One labelled image; only the bubble is a live region; only the bubble and the report card
 * take the pointer.
 */
export function GlimDeskView(p: GlimDeskViewProps) {
  const { hidden } = useContext(GlimContext);
  const clip = `desk-clip-${useId().replace(/[^a-zA-Z0-9-]/g, "")}`;
  if (hidden) {
    return null;
  }
  const { mood } = p;
  const size = p.size ?? "full";
  return (
    <div className={`desk desk-motion-${p.motion} desk-${size} desk-mood-${mood.mood}`}>
      <p className="speech desk-say" aria-live="polite">{p.say ?? mood.say}</p>
      <div className="desk-stage">
        <svg className="desk-svg" viewBox="0 0 180 120" width={size === "full" ? 180 : 120} role="img" aria-label={mood.label}>
          <rect className="d-wall" width="180" height="120" />
          <Window sky={mood.window} />
          <Clock now={p.now} />
          <rect className="d-floor" y="111" width="180" height="9" />
          <rect className="d-chair" x="18" y="58" width="6" height="36" rx="1" />
          <rect className="d-chair" x="22" y="88" width="40" height="5" rx="1" />
          <rect className="d-chair" x="40" y="93" width="4" height="15" />
          <rect className="d-chair" x="28" y="108" width="28" height="3" rx="1" />
          <svg x="20" y="36" width="49" height="56" viewBox="0 0 56 64">
            <GlimParts pose={mood.pose} {...(mood.holding === undefined ? {} : { holding: mood.holding })} />
          </svg>
          <rect className="d-desk" x="70" y="82" width="106" height="5" rx="1" />
          <rect className="d-desk" x="74" y="87" width="4" height="24" />
          <rect className="d-desk" x="168" y="87" width="4" height="24" />
          <Laptop mood={mood} clip={clip} />
          <Mug />
          <Lamp lamp={mood.lamp} />
        </svg>
        <span className="desk-mini" aria-hidden="true"><GlimFigure pose={mood.pose} {...(mood.holding === undefined ? {} : { holding: mood.holding })} size={48} /></span>
        {mood.reportCard ? <a className="desk-card" href={p.reportHref}>Morning report ›</a> : null}
      </div>
    </div>
  );
}

function usePageHidden(): boolean {
  const [hidden, setHidden] = useState(() => typeof document !== "undefined" && document.hidden);
  useEffect(() => {
    const on = (): void => setHidden(document.hidden);
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return hidden;
}

/** The desk, live: real crew state from the page's context, the time each second, and calm motion after 60 s. */
export function GlimDesk({ size = "full", say }: { readonly size?: "full" | "small"; readonly say?: string }) {
  const { hidden, desk } = useContext(GlimContext);
  const pageHidden = usePageHidden();
  const [now, setNow] = useState(() => new Date());
  const changed = useRef<{ mood: string; at: number }>({ mood: "", at: Date.now() });
  useEffect(() => {
    if (pageHidden) {
      return undefined;
    }
    const timer = setInterval(() => setNow(new Date()), 1_000);
    return () => clearInterval(timer);
  }, [pageHidden]);
  if (hidden || desk === undefined) {
    return null;
  }
  const mood = deskMood(desk.state, now.getTime(), now);
  if (changed.current.mood !== mood.mood) {
    changed.current = { mood: mood.mood, at: now.getTime() };
  }
  const motion = deskMotion({ reducedMotion: desk.reducedMotion, hidden: pageHidden, sinceChangeMs: now.getTime() - changed.current.at });
  return <GlimDeskView mood={mood} motion={motion} now={now} reportHref={desk.reportHref} size={size} {...(say === undefined ? {} : { say })} />;
}

/**
 * No case open: Glim's desk, small, at the bottom right, in its own row under the view (so it never covers content),
 * with the crew status in plain words. Without crew state yet, Glim just sits there.
 */
export function GlimLedge({ text }: { readonly text: string }) {
  const { hidden, desk } = useContext(GlimContext);
  if (hidden) {
    return null;
  }
  return (
    <aside className="glim-ledge" aria-label="Glim">
      {desk === undefined ? (
        <>
          <p className="speech speech-ledge" aria-live="polite">{text}</p>
          <div className="glim-seat"><GlimFigure pose="sit" size={GLIM_EMPTY_PX} /><div className="g-ledge" /></div>
        </>
      ) : <GlimDesk size="small" say={text} />}
    </aside>
  );
}
