/**
 * Glim's state (docs/architecture.md §20, guide-character skill): one pure function from crew events to mood,
 * the seven segment glows, the lamp and the bubble. Bubbles come only from narration events, with their source,
 * so Glim never says anything the crew didn't log. Every call returns a new object.
 */
export const STAGE_NAMES = ["trigger", "screen", "reproduce", "investigate", "change", "verify", "deliver"] as const;

export type Mood = "idle" | "working" | "thinking" | "waiting" | "happy" | "sad" | "needsYou" | "alarmed" | "asleep" | "waking";
export type SegmentGlow = "unlit" | "done" | "running" | "needsPerson" | "failed" | "skipped";
export type Lamp = "normal" | "alert" | "amber";

export interface Bubble {
  readonly text: string;
  readonly sourceLabel?: string;
  readonly sourceUrl?: string;
}

export interface GuideState {
  readonly mood: Mood;
  readonly segments: readonly SegmentGlow[];
  readonly lamp: Lamp;
  readonly bubble?: Bubble;
  /** The current case recorded an ending that is not a fix: its completion is no reason to be happy. */
  readonly noFix?: boolean;
}

/** A `case.meta` detail that records an ending other than `fixed`. */
export function endsWithoutFix(detail: string): boolean {
  try {
    const ending = (JSON.parse(detail) as { ending?: unknown } | null)?.ending;
    return typeof ending === "string" && ending !== "fixed";
  } catch {
    return false;
  }
}

/** The state without the current case's ending (it is over). */
function settled(s: GuideState): GuideState {
  return { mood: s.mood, segments: s.segments, lamp: s.lamp, ...(s.bubble === undefined ? {} : { bubble: s.bubble }) };
}

/** The part of a night-log line (from the SSE stream) Glim reads, plus `stream.lost` and `idle` from the page. */
export interface CrewEvent {
  readonly event: string;
  readonly stage?: string | null;
  readonly detail?: string;
  readonly what?: string;
  readonly why?: string;
  readonly source?: { readonly type: string; readonly ref: string; readonly url?: string };
}

export const INITIAL_GUIDE_STATE: GuideState = { mood: "idle", segments: STAGE_NAMES.map((): SegmentGlow => "unlit"), lamp: "normal" };

/** Stages where a model or Tirion is at work. */
const THINKING_STAGES: ReadonlySet<string> = new Set(["investigate", "change"]);

const GLOW: Readonly<Record<string, SegmentGlow>> = { done: "done", skipped: "skipped", needs_person: "needsPerson", failed: "failed", running: "running" };

function withSegment(state: GuideState, stage: string | null | undefined, glow: SegmentGlow): GuideState {
  const i = STAGE_NAMES.indexOf(stage as (typeof STAGE_NAMES)[number]);
  return i < 0 ? state : { ...state, segments: state.segments.map((g, n) => (n === i ? glow : g)) };
}

function onNarrate(state: GuideState, e: CrewEvent): GuideState {
  const src = e.source;
  const bubble: Bubble = {
    text: e.why === undefined || e.why === "" ? (e.what ?? "") : `${e.what ?? ""}: ${e.why}`,
    ...(src === undefined ? {} : { sourceLabel: `${src.type} ${src.ref}` }),
    ...(src?.url === undefined ? {} : { sourceUrl: src.url }),
  };
  const next = { ...state, bubble };
  if (e.stage === "screen" && e.what?.startsWith("Screen verdict:") === true) {
    const quarantined = e.what.endsWith("quarantine");
    return { ...next, lamp: quarantined ? "alert" : "normal", mood: quarantined ? "alarmed" : next.mood };
  }
  return next;
}

function onResume(state: GuideState, e: CrewEvent): GuideState {
  const detail = e.detail ?? "";
  const at = detail.indexOf(" at ");
  return { ...state, mood: "waking", bubble: { text: at < 0 ? detail : `Picked up${detail.slice(at)}` } };
}

export function guideState(prev: GuideState, e: CrewEvent): GuideState {
  switch (e.event) {
    case "stage.started":
      return { ...withSegment(prev, e.stage, "running"), mood: THINKING_STAGES.has(e.stage ?? "") ? "thinking" : "working" };
    case "stage.finished": {
      const glow = GLOW[e.detail ?? "done"] ?? "done";
      return { ...withSegment(prev, e.stage, glow), mood: glow === "needsPerson" ? "needsYou" : prev.mood };
    }
    case "stage.failed":
      return { ...withSegment(prev, e.stage, "failed"), mood: "sad" };
    case "narrate":
      return onNarrate(prev, e);
    case "case.meta":
      return endsWithoutFix(e.detail ?? "") ? { ...prev, noFix: true } : prev;
    case "case.completed":
      // Only a fix is a reason to be happy; a case that ended without one is just over.
      return { ...settled(prev), mood: prev.noFix === true ? "idle" : "happy" };
    case "case.failed":
      return { ...settled(prev), mood: "sad" };
    case "case.resumed":
      return onResume(prev, e);
    case "stream.lost":
      return { ...prev, mood: "asleep" };
    case "idle":
      return { ...prev, mood: "idle" };
    default:
      return prev;
  }
}

/** Segment meaning in words (accessibility). */
export function segmentLabel(index: number, glow: SegmentGlow | string): string {
  const name = STAGE_NAMES[index] ?? "?";
  return `Stage ${index + 1} of ${STAGE_NAMES.length}, ${name.charAt(0).toUpperCase()}${name.slice(1)}: ${glow}`;
}
