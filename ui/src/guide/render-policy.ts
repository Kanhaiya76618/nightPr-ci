import type { Mood } from "./guideState.js";

/**
 * When and how fast Glim draws (docs/architecture.md §20.5): 3D only with WebGL, no reduced motion and animation
 * on; the pixel ratio capped at 1.5; on demand when idle, at most 30 fps while animating, nothing while hidden.
 */
export const MAX_DPR = 1.5;
export const MAX_FPS = 30;
/** Where a person's "animation off" choice is kept (per browser profile). */
export const ANIMATION_KEY = "nc-glim-animation";

export interface RenderCapabilities {
  readonly webgl: boolean;
  readonly reducedMotion: boolean;
  readonly animationOff: boolean;
}

export function chooseRenderer(c: RenderCapabilities): "3d" | "2d" {
  return c.webgl && !c.reducedMotion && !c.animationOff ? "3d" : "2d";
}

/** Moods with no motion: drawn once when they change, then left alone. */
const STILL: ReadonlySet<Mood> = new Set(["idle", "asleep"]);

export interface FrameLoop {
  readonly mode: "stopped" | "demand" | "animating";
  readonly fps: number;
}

export function frameLoopFor(mood: Mood, hidden: boolean): FrameLoop {
  if (hidden) {
    return { mode: "stopped", fps: 0 };
  }
  return STILL.has(mood) ? { mode: "demand", fps: 0 } : { mode: "animating", fps: MAX_FPS };
}
