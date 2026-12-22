import { STATUS_META, toStatus } from "../stage-cell.js";
import { endsWithoutFix, STAGE_NAMES } from "./guideState.js";

/**
 * Where Glim stands on the run timeline and what it does there (guide-character skill). Pure: the component
 * reads this and never decides on its own.
 */
export type GlimAction = "stand" | "sign" | "wave" | "jump" | "sit";

/** Every pose of the one Glim figure, drawn from the same parts (Glim.tsx). */
export const GLIM_POSES = ["stand", "hop", "sit", "type", "sip", "wave", "cheer", "lean-back", "stretch"] as const;
export type GlimPoseName = (typeof GLIM_POSES)[number];
/** What Glim's right hand holds. */
export type GlimHolding = "lantern" | "mug" | "sign" | "report" | "none";

export interface GlimPose {
  /** The node Glim stands on (0 = Trigger). */
  readonly at: number;
  /** The node it hops from (equal to `at` when it does not move). */
  readonly from: number;
  readonly hop: boolean;
  readonly action: GlimAction;
  /** False with prefers-reduced-motion: no hop, no jump, it just appears at the node. */
  readonly motion: boolean;
}

const PASSED = new Set(["done", "skipped"]);
const STUCK = new Set(["failed", "needs_person"]);

/** The current stage: the first stuck one, else the one working, else the first not passed; Deliver when all passed. */
export function currentStageIndex(statuses: readonly string[]): number {
  const stuck = statuses.findIndex((s) => STUCK.has(s));
  if (stuck >= 0) {
    return stuck;
  }
  const running = statuses.indexOf("running");
  if (running >= 0) {
    return running;
  }
  const next = STAGE_NAMES.findIndex((_, i) => !PASSED.has(statuses[i] ?? "pending"));
  return next < 0 ? STAGE_NAMES.length - 1 : next;
}

const allPassed = (statuses: readonly string[]): boolean => STAGE_NAMES.every((_, i) => PASSED.has(statuses[i] ?? "pending"));

function actionOf(statuses: readonly string[], at: number, caseStatus?: string): GlimAction {
  const here = statuses[at];
  if (here === "failed") {
    return "sign";
  }
  if (here === "needs_person") {
    return "wave";
  }
  if (!allPassed(statuses)) {
    return "stand";
  }
  // Only a fixed case is cheered; one that fixed nothing just stands, one that waits for a person waves.
  if (caseStatus === undefined || caseStatus === "done") {
    return "jump";
  }
  return caseStatus === "needs_person" ? "wave" : "stand";
}

export function glimPose(statuses: readonly string[], previousAt: number | undefined, reducedMotion: boolean, caseStatus?: string): GlimPose {
  const at = currentStageIndex(statuses);
  const from = reducedMotion || previousAt === undefined ? at : previousAt;
  return { at, from, hop: from !== at, action: actionOf(statuses, at, caseStatus), motion: !reducedMotion };
}

const title = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;

/** What each stage is about to do: fixed product copy, never a claim about the case. */
const NEXT: Readonly<Record<string, string>> = {
  trigger: "Now opening the case.",
  screen: "Now checking the change is safe to run.",
  reproduce: "Now running the tests in Docker, with no network.",
  investigate: "Now looking for the cause.",
  change: "Now writing a fix.",
  verify: "Now checking the fix.",
  deliver: "Now opening the pull request.",
};

export interface GlimBubble {
  readonly stage: string;
  readonly text: string;
}

/** The bubble: what passed or stopped, in the stage's own words (from its narration), and what happens next. */
export function glimBubble(
  stages: readonly { readonly stage: string; readonly status: string; readonly why: string }[],
  ending?: { readonly status: string; readonly why?: string },
): GlimBubble {
  const statuses = stages.map((s) => s.status);
  const at = currentStageIndex(statuses);
  const here = stages[at] ?? { stage: STAGE_NAMES[at] ?? "trigger", status: "pending", why: "" };
  const name = title(here.stage);
  if (here.status === "failed") {
    return { stage: here.stage, text: here.why === "" ? `Stopped at ${name}.` : `Stopped at ${name}: ${here.why}` };
  }
  if (here.status === "needs_person") {
    return { stage: here.stage, text: `${name} needs you. See the Needs you link.` };
  }
  if (ending !== undefined && ending.status !== "done" && allPassed(statuses)) {
    const label = STATUS_META[toStatus(ending.status)].label;
    return { stage: here.stage, text: ending.why === undefined || ending.why === "" ? `${label}.` : `${label}: ${ending.why}` };
  }
  if (actionOf(statuses, at) === "jump") {
    return { stage: here.stage, text: "All seven stages are done." };
  }
  const before = stages[at - 1];
  if (before === undefined || before.status !== "done") {
    return { stage: here.stage, text: here.status === "running" ? `Working on ${name} now.` : `Waiting for ${name} to start.` };
  }
  const passed = before.why === "" ? `${title(before.stage)} passed.` : `${title(before.stage)} passed: ${before.why}.`;
  return { stage: here.stage, text: `${passed} ${NEXT[here.stage] ?? ""}`.trim() };
}

/**
 * Glim's night desk. Its mood comes only from real crew state: the read model's cases, the night log's stream, the
 * crew's stop request and whether a morning report exists. Never animate work that isn't happening.
 */
export interface CrewState {
  /** `state/STOP` exists: the crew is stopping or stopped. */
  readonly stopping: boolean;
  readonly needsYou: boolean;
  /** The newest case failed. */
  readonly latestFailed: boolean;
  /** A worker holds this case (a lease line, and the case has not ended since). */
  readonly held?: { readonly caseId: string; readonly stage?: string };
  /** The last real stage pass (a `stage.finished` with `done`) of the held case. */
  readonly lastPass?: { readonly stage: string; readonly at: number };
  readonly reportReady: boolean;
}

/** A night-log line, as crewStateOf reads it. */
interface CrewLine {
  readonly ts: string;
  readonly caseId: string | null;
  readonly event: string;
  readonly stage: string | null;
  readonly detail: string;
}

const CASE_ENDS = new Set(["case.completed", "case.failed", "case.live_failed", "case.needs_person", "case.stopped"]);

export function crewStateOf(input: {
  readonly lines: readonly CrewLine[];
  readonly cases: readonly { readonly caseId: string; readonly status: string; readonly updatedAt: string }[];
  readonly stopping: boolean;
  readonly reportReady: boolean;
}): CrewState {
  let held: { caseId: string; stage?: string } | undefined;
  let lastPass: { stage: string; at: number } | undefined;
  let noFix = false;
  for (const l of input.lines) {
    if (l.event === "case.leased" && l.caseId !== null) {
      held = { caseId: l.caseId };
      lastPass = undefined;
      noFix = false;
    } else if (held !== undefined && l.caseId === held.caseId) {
      if (CASE_ENDS.has(l.event)) {
        held = undefined;
      } else if (l.event === "stage.started" && l.stage !== null) {
        held = { ...held, stage: l.stage };
      } else if (l.event === "case.meta" && endsWithoutFix(l.detail)) {
        // A case that fixed nothing gets no thumbs-up for its stages.
        noFix = true;
        lastPass = undefined;
      } else if (l.event === "stage.finished" && l.detail === "done" && l.stage !== null && !noFix) {
        lastPass = { stage: l.stage, at: Date.parse(l.ts) };
      }
    }
  }
  const newest = [...input.cases].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  return {
    stopping: input.stopping,
    needsYou: input.cases.some((c) => c.status === "needs_person"),
    latestFailed: newest?.status === "failed",
    reportReady: input.reportReady,
    ...(held === undefined ? {} : { held }),
    ...(held === undefined || lastPass === undefined ? {} : { lastPass }),
  };
}

export type DeskMoodName = "stopped" | "needsYou" | "failed" | "working" | "passed" | "report" | "idle";

export interface DeskMood {
  readonly mood: DeskMoodName;
  readonly pose: GlimPoseName;
  readonly holding?: GlimHolding;
  readonly screen: "code" | "alert" | "off" | "idle";
  readonly screenText?: string;
  readonly window: "night" | "day" | "sunrise";
  readonly lamp: "on" | "dim";
  readonly laptop: "open" | "closed";
  readonly reportCard: boolean;
  /** The SVG's label, following the mood. */
  readonly label: string;
  /** The bubble: crew state in fixed words plus a fixed next step. */
  readonly say: string;
}

/** How long the thumbs-up after a real stage pass lasts. */
export const DESK_PASS_MS = 2_000;

const isNight = (at: Date): boolean => at.getHours() >= 19 || at.getHours() < 7;

/** The desk's mood; when several apply: stopped > needs you > failed > working > (report ready) > idle. */
export function deskMood(s: CrewState, nowMs: number, local: Date): DeskMood {
  const sky = isNight(local) ? "night" : "day";
  const base = { screen: "idle" as const, window: sky as DeskMood["window"], lamp: "on" as const, laptop: "open" as const, reportCard: false };
  if (s.stopping) {
    return { ...base, mood: "stopped", pose: "sit", screen: "off", lamp: "dim", laptop: "closed", label: "Glim sits still: the crew is stopped", say: "The crew is stopped. Nothing runs until it starts again." };
  }
  if (s.needsYou) {
    return { ...base, mood: "needsYou", pose: "wave", label: "Glim is waving: a case needs you", say: "A case needs you. See the Needs you link." };
  }
  if (s.latestFailed) {
    return { ...base, mood: "failed", pose: "lean-back", screen: "alert", label: "Glim leans back: the latest case failed", say: "The latest case failed. Open it to see the error." };
  }
  if (s.held !== undefined) {
    const stage = title(s.held.stage ?? "trigger");
    const pass = s.lastPass;
    if (pass !== undefined && nowMs - pass.at >= 0 && nowMs - pass.at < DESK_PASS_MS) {
      const passed = title(pass.stage);
      return { ...base, mood: "passed", pose: "cheer", screen: "code", screenText: passed, label: `Glim gives a thumbs-up: ${passed} passed`, say: `${passed} passed. On to the next stage.` };
    }
    return { ...base, mood: "working", pose: "type", screen: "code", screenText: stage, label: `Glim is typing: working on ${stage}`, say: `Working on ${stage}.` };
  }
  if (s.reportReady) {
    return { ...base, mood: "report", pose: "stretch", window: "sunrise", reportCard: true, label: "Glim holds up the morning report", say: "The morning report is ready. Click the card to read it." };
  }
  return {
    ...base, mood: "idle", pose: "sip",
    label: sky === "night" ? "Glim sips coffee and watches the moon" : "Glim sips coffee",
    say: "All quiet. I'm watching for the next case.",
  };
}

export type DeskMotion = "full" | "calm" | "paused" | "off";

/** After this long with no change, only the blink and the steam keep moving. */
export const DESK_CALM_AFTER_MS = 60_000;

export function deskMotion(m: { readonly reducedMotion: boolean; readonly hidden: boolean; readonly sinceChangeMs: number }): DeskMotion {
  if (m.reducedMotion) {
    return "off";
  }
  if (m.hidden) {
    return "paused";
  }
  return m.sinceChangeMs >= DESK_CALM_AFTER_MS ? "calm" : "full";
}
