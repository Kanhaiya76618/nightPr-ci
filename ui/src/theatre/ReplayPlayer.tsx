import { useEffect, useMemo, useReducer, useState } from "react";
import { api, type Narration } from "../api.js";
import { buildTimeline, frameAt, playerReducer, stepsUntil, type FrameRef, type PlayerAction, type PlayerState, type Speed } from "./player.js";

/** How often the player advances while playing. */
const TICK_MS = 100;
const SPEEDS: readonly Speed[] = [1, 2, 4];

/** A frame image loaded with the API token (an <img src> can't send a header), cached per URL. */
function useFrameImage(url: string | undefined): string | undefined {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    if (url === undefined) {
      setSrc(undefined);
      return undefined;
    }
    let live = true;
    api.objectUrl(url).then((u) => live && setSrc(u), () => live && setSrc(undefined));
    return () => {
      live = false;
    };
  }, [url]);
  return src;
}

const clock = (ms: number): string => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;

/**
 * The Chromium player: replays a case from its narration and saved frames, with play, pause, 1×/2×/4× and a
 * scrubber. Narration and frames stay in sync by timestamp.
 */
export function Player({ narration, frames }: { readonly narration: readonly Narration[]; readonly frames: readonly FrameRef[] }) {
  const timeline = useMemo(() => buildTimeline(narration, frames), [narration, frames]);
  const [state, dispatch] = useReducer(
    (s: PlayerState, a: PlayerAction) => playerReducer(s, a, timeline),
    { positionMs: 0, playing: false, speed: 1 },
  );
  useEffect(() => {
    if (!state.playing) {
      return undefined;
    }
    const timer = setInterval(() => dispatch({ type: "tick", dtMs: TICK_MS }), TICK_MS);
    return () => clearInterval(timer);
  }, [state.playing]);
  const frame = frameAt(timeline, state.positionMs);
  const src = useFrameImage(frame?.url);
  const steps = stepsUntil(timeline, state.positionMs);
  const latest = steps.at(-1);
  return (
    <section className="player" aria-label="Replay player">
      <div className="player-screen">
        {src === undefined
          ? <p className="player-empty">{frames.length === 0 ? "No Chromium frames for this case: narration only." : "Waiting for the first frame…"}</p>
          : <img src={src} alt={`Chromium, journey ${frame?.journey ?? ""} (${frame?.label ?? ""})`} width={960} height={540} />}
      </div>
      <div className="player-controls">
        <button type="button" onClick={() => dispatch({ type: state.playing ? "pause" : "play" })}>{state.playing ? "Pause" : "Play"}</button>
        {SPEEDS.map((s) => (
          <button key={s} type="button" aria-pressed={state.speed === s} onClick={() => dispatch({ type: "speed", speed: s })}>{s}×</button>
        ))}
        <input
          type="range" min={0} max={Math.max(timeline.durationMs, 1)} step={100} value={state.positionMs} aria-label="Scrubber"
          onChange={(e) => dispatch({ type: "seek", positionMs: Number(e.target.value) })}
        />
        <time>{clock(state.positionMs)} / {clock(timeline.durationMs)}</time>
      </div>
      {latest === undefined ? null : <p className="player-caption"><strong>{latest.agent}</strong> {latest.what}{latest.why === undefined || latest.why === "" ? "" : ` because ${latest.why}`}</p>}
    </section>
  );
}
