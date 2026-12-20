/**
 * The Night Theatre replay player (docs/architecture.md §19.2): narration and Witness frames of a finished case
 * on one timeline, synced by timestamp. Pure functions, so the component only renders.
 */
export interface Timed {
  readonly ts: string;
}

export interface FrameRef extends Timed {
  readonly url: string;
  readonly label: string;
  readonly journey: string;
}

export interface Timeline<N extends Timed, F extends Timed> {
  readonly startMs: number;
  readonly durationMs: number;
  /** Sorted by time; `atMs` is the offset from the start. */
  readonly narration: readonly (N & { readonly atMs: number })[];
  readonly frames: readonly (F & { readonly atMs: number })[];
}

export function buildTimeline<N extends Timed, F extends Timed>(narration: readonly N[], frames: readonly F[]): Timeline<N, F> {
  const all = [...narration, ...frames].map((x) => Date.parse(x.ts)).filter((t) => !Number.isNaN(t));
  const startMs = all.length === 0 ? 0 : Math.min(...all);
  const endMs = all.length === 0 ? 0 : Math.max(...all);
  const place = <T extends Timed>(xs: readonly T[]): (T & { atMs: number })[] =>
    xs.map((x) => ({ ...x, atMs: Date.parse(x.ts) - startMs })).sort((a, b) => a.atMs - b.atMs);
  return { startMs, durationMs: endMs - startMs, narration: place(narration), frames: place(frames) };
}

/** The frame on screen at a position: the last one at or before it (thinned frames: the nearest earlier one). */
export function frameAt<N extends Timed, F extends Timed>(tl: Timeline<N, F>, positionMs: number): (F & { atMs: number }) | undefined {
  let found: (F & { atMs: number }) | undefined;
  for (const f of tl.frames) {
    if (f.atMs > positionMs) {
      break;
    }
    found = f;
  }
  return found;
}

/** Narrated steps that have happened by a position. */
export function stepsUntil<N extends Timed, F extends Timed>(tl: Timeline<N, F>, positionMs: number): (N & { atMs: number })[] {
  return tl.narration.filter((n) => n.atMs <= positionMs);
}

export type Speed = 1 | 2 | 4;

export interface PlayerState {
  readonly positionMs: number;
  readonly playing: boolean;
  readonly speed: Speed;
}

export type PlayerAction =
  | { readonly type: "play" }
  | { readonly type: "pause" }
  | { readonly type: "speed"; readonly speed: Speed }
  | { readonly type: "seek"; readonly positionMs: number }
  | { readonly type: "tick"; readonly dtMs: number };

export function playerReducer<N extends Timed, F extends Timed>(s: PlayerState, a: PlayerAction, tl: Timeline<N, F>): PlayerState {
  const clamp = (ms: number): number => Math.min(Math.max(ms, 0), tl.durationMs);
  switch (a.type) {
    case "play":
      return { ...s, playing: true, positionMs: s.positionMs >= tl.durationMs ? 0 : s.positionMs };
    case "pause":
      return { ...s, playing: false };
    case "speed":
      return { ...s, speed: a.speed };
    case "seek":
      return { ...s, positionMs: clamp(a.positionMs) };
    case "tick": {
      if (!s.playing) {
        return s;
      }
      const positionMs = clamp(s.positionMs + a.dtMs * s.speed);
      return { ...s, positionMs, playing: positionMs < tl.durationMs };
    }
  }
}
