import type { GuideState, Lamp, Mood, SegmentGlow } from "./guideState.js";

/**
 * Glim's 3D body as data (docs/architecture.md §20.1, guide-character skill §2): procedural geometry only, so
 * there are no model files, textures or fonts. The component reads this plan and never decides looks itself.
 */
export const SEGMENT_COLOURS: Readonly<Record<SegmentGlow, string>> = {
  unlit: "#2a2640",
  done: "#3fb27f",
  running: "#f0a830",
  needsPerson: "#f0a830",
  failed: "#e0524d",
  skipped: "#55526a",
};

const LAMP_COLOURS: Readonly<Record<Lamp, string>> = { normal: "#fff4d6", alert: "#e0524d", amber: "#f0a830" };

export function lampColour(lamp: Lamp): string {
  return LAMP_COLOURS[lamp];
}

/** Eye shapes per mood: the only face Glim has (no mouth, no eyebrows). */
export type EyeShape = "dot" | "arc" | "dash" | "ring" | "chevron" | "cursor" | "low";
export const EYE_SHAPES: Readonly<Record<Mood, EyeShape>> = {
  idle: "dot",
  working: "dot",
  thinking: "cursor",
  waiting: "dot",
  happy: "arc",
  sad: "low",
  needsYou: "ring",
  alarmed: "chevron",
  asleep: "dash",
  waking: "ring",
};

/** Sphere detail: low enough for the ~5k triangle budget, high enough to look round at 200 px. */
export const SEGMENT_DETAIL = { width: 20, height: 14 } as const;
export const HEAD_DETAIL = { width: 24, height: 16 } as const;
export const LAMP_RADIAL = 12;
export const DISC_SEGMENTS = 16;

const FIRST_RADIUS = 0.42;
const LAST_RADIUS = 0.22;
/** Frosted glass without transmission (too slow): transparent standard material. */
const GLASS_OPACITY = 0.85;

export interface SegmentPlan {
  readonly radius: number;
  readonly emissive: string;
  readonly opacity: number;
  /** Running and needs-person segments pulse; the rest glow steadily. */
  readonly pulse: boolean;
}

export interface BodyPlan {
  readonly segments: readonly SegmentPlan[];
  readonly eyes: EyeShape;
  readonly lamp: string;
  readonly mood: Mood;
}

export function bodyPlan(state: GuideState): BodyPlan {
  const n = state.segments.length;
  return {
    segments: state.segments.map((glow, i) => ({
      radius: FIRST_RADIUS - ((FIRST_RADIUS - LAST_RADIUS) * i) / Math.max(1, n - 1),
      emissive: SEGMENT_COLOURS[glow],
      opacity: GLASS_OPACITY,
      pulse: glow === "running" || glow === "needsPerson",
    })),
    eyes: EYE_SHAPES[state.mood],
    lamp: lampColour(state.lamp),
    mood: state.mood,
  };
}

/** Triangles in a three.js SphereGeometry: the poles are fans, every other row is quads. */
function sphereTriangles(width: number, height: number): number {
  return width * (2 * height - 2);
}

/** The whole body's triangle count (head, visor, eyes, lamp, moon notch, seven segments). */
export function triangleCount(): number {
  const box = 12;
  const segments = 7 * sphereTriangles(SEGMENT_DETAIL.width, SEGMENT_DETAIL.height);
  const head = sphereTriangles(HEAD_DETAIL.width, HEAD_DETAIL.height);
  const visor = box;
  const eyes = 2 * box;
  const lamp = LAMP_RADIAL * 4 + DISC_SEGMENTS;
  const moon = 2 * DISC_SEGMENTS;
  return segments + head + visor + eyes + lamp + moon;
}
