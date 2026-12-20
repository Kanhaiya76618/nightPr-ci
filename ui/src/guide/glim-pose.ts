import { STAGE_NAMES } from "./guideState.js";

/**
 * Where Glim stands on the run timeline and what it does there (guide-character skill). Pure: the component
 * reads this and never decides on its own.
 */
export type GlimAction = "stand" | "sign" | "wave" | "jump" | "sit";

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

function actionOf(statuses: readonly string[], at: number): GlimAction {
  const here = statuses[at];
  if (here === "failed") {
    return "sign";
  }
  if (here === "needs_person") {
    return "wave";
  }
  const allPassed = STAGE_NAMES.every((_, i) => PASSED.has(statuses[i] ?? "pending"));
  return allPassed ? "jump" : "stand";
}

export function glimPose(statuses: readonly string[], previousAt: number | undefined, reducedMotion: boolean): GlimPose {
  const at = currentStageIndex(statuses);
  const from = reducedMotion || previousAt === undefined ? at : previousAt;
  return { at, from, hop: from !== at, action: actionOf(statuses, at), motion: !reducedMotion };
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
export function glimBubble(stages: readonly { readonly stage: string; readonly status: string; readonly why: string }[]): GlimBubble {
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
