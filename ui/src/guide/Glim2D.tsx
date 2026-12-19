import { useState } from "react";
import { segmentLabel, type GuideState, type Mood } from "./guideState.js";

/** Segment colours, always paired with a label in text (never colour alone). */
const FILL: Readonly<Record<string, string>> = {
  unlit: "#3a3550",
  done: "#3fb27f",
  running: "#f0a830",
  needsPerson: "#f0a830",
  failed: "#e0524d",
  skipped: "#6b6880",
};

/** Eye shapes per mood: the only facial feature (no mouth, no eyebrows). */
function Eyes({ mood }: { readonly mood: Mood }) {
  const stroke = { stroke: "#cfe8ff", strokeWidth: 3, strokeLinecap: "round" as const, fill: "none" };
  if (mood === "happy") {
    return <g {...stroke}><path d="M22 30 l4 -4 l4 4" /><path d="M36 30 l4 -4 l4 4" /></g>;
  }
  if (mood === "asleep") {
    return <g {...stroke}><path d="M22 29 h8" /><path d="M36 29 h8" /></g>;
  }
  if (mood === "alarmed") {
    return <g {...stroke}><path d="M22 26 l7 3 l-7 3" /><path d="M44 26 l-7 3 l7 3" /></g>;
  }
  if (mood === "thinking") {
    return <rect x="30" y="24" width="5" height="10" fill="#cfe8ff" />;
  }
  const r = mood === "waking" ? 4 : 3;
  return <g fill="#cfe8ff"><circle cx="26" cy="29" r={r} /><circle cx="40" cy="29" r={r} /></g>;
}

const LAMP: Readonly<Record<string, string>> = { normal: "#fff4d6", alert: "#e0524d", amber: "#f0a830" };

/**
 * Glim in 2D: an ink-violet head with a visor, a headlamp and a crescent badge, and seven segments that are the
 * case's seven stages. It is a button; its bubble is only ever a narration event, mirrored in an aria-live region.
 */
export function Glim2D({ state }: { readonly state: GuideState }) {
  const [open, setOpen] = useState(false);
  const bubble = state.bubble;
  return (
    <div className="glim">
      {open && bubble !== undefined ? (
        <div className="glim-bubble" role="note">
          <p>{bubble.text}</p>
          {bubble.sourceLabel === undefined ? null : bubble.sourceUrl === undefined ? (
            <small>source: {bubble.sourceLabel}</small>
          ) : (
            <a href={bubble.sourceUrl} target="_blank" rel="noreferrer">source: {bubble.sourceLabel}</a>
          )}
        </div>
      ) : null}
      <button type="button" className="glim-button" aria-label="Glim, the guide: what is the crew doing?" onClick={() => setOpen((o) => !o)}>
        <svg viewBox="0 0 200 70" width="200" height="70" aria-hidden="true">
          {state.segments.map((glow, i) => (
            <circle key={i} cx={176 - i * 16} cy={44} r={11 - i * 0.8} fill={FILL[glow] ?? FILL["unlit"]} stroke="#ffffff33" />
          )).reverse()}
          <g transform="translate(150 8)">
            <rect x="0" y="6" width="44" height="40" rx="18" fill="#3b2a5a" />
            <rect x="8" y="18" width="36" height="18" rx="8" fill="#120e1f" transform="translate(-4 0)" />
            <circle cx="22" cy="6" r="4" fill={LAMP[state.lamp]} />
            <path d="M36 21 a3 3 0 1 0 0 5 a2.3 2.3 0 1 1 0 -5" fill="#cfe8ff" />
            <g transform="translate(-11 -5)"><Eyes mood={state.mood} /></g>
          </g>
        </svg>
      </button>
      <div className="sr-only" aria-live="polite">{bubble?.text ?? ""}</div>
      <ul className="sr-only">
        {state.segments.map((glow, i) => <li key={i}>{segmentLabel(i, glow)}</li>)}
      </ul>
    </div>
  );
}
