/**
 * The Witness browser panel as data: actions in plain words, the frame for a step, step-by-step replay, the
 * before/after pairing, live records, and why a case has no frames. Pure functions, so the component only renders.
 */
export type Build = "before" | "after";

export interface WitnessTarget {
  readonly role: string;
  readonly name: string;
}

export interface WitnessAction {
  readonly workspaceId: string;
  readonly caseId: string;
  readonly label: Build;
  readonly journey: string;
  readonly step: number;
  readonly ts: number;
  readonly url: string;
  readonly title?: string;
  readonly action: "goto" | "click" | "type" | "assert" | "screenshot";
  readonly target?: WitnessTarget;
  readonly value?: string;
  readonly x?: number;
  readonly y?: number;
  readonly result: "pass" | "fail";
  readonly note?: string;
  readonly frame?: string;
}

export interface WitnessFrame {
  readonly ts: number;
  readonly url: string;
  readonly label: Build;
  readonly journey: string;
}

export interface Viewport {
  readonly width: number;
  readonly height: number;
}

export interface WitnessRunData {
  readonly viewport: Viewport;
  readonly frames: readonly WitnessFrame[];
  readonly actions: readonly WitnessAction[];
}

export type LiveRecord =
  | ({ readonly kind: "action" } & WitnessAction)
  | ({ readonly kind: "frame" } & WitnessFrame)
  | ({ readonly kind: "drop" } & WitnessFrame)
  | {
    readonly kind: "run"; readonly label: Build; readonly journey: string; readonly viewport: Viewport;
    readonly workspaceId?: string; readonly caseId?: string; readonly ts?: number;
  };

export const emptyRun = (): WitnessRunData => ({ viewport: { width: 1280, height: 720 }, frames: [], actions: [] });

function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

/** One action as a person would say it. */
export function actionSentence(a: WitnessAction): string {
  const name = a.target?.name ?? "the page";
  switch (a.action) {
    case "goto":
      return `Opened ${pathOf(a.url)}`;
    case "type":
      return `Typed '${a.value ?? ""}' in ${name}`;
    case "click":
      return `Clicked ${name}`;
    case "assert":
      return `Checked: ${a.note ?? name} ${a.result === "pass" ? "✓" : "✕"}`;
    case "screenshot":
      return a.note === undefined ? "Took a picture" : `Took a picture: ${a.note}`;
  }
}

/** The frame on screen at an action: the last of its build and journey at or before it (else the first after). */
export function frameFor(frames: readonly WitnessFrame[], a: WitnessAction): WitnessFrame | undefined {
  const same = frames.filter((f) => f.label === a.label && f.journey === a.journey);
  return same.filter((f) => f.ts <= a.ts).at(-1) ?? same[0];
}

export interface StepState {
  readonly index: number;
  readonly label: Build;
}

export type StepAction =
  | { readonly type: "back" }
  | { readonly type: "forward" }
  | { readonly type: "jump"; readonly index: number }
  | { readonly type: "show"; readonly label: Build; readonly index: number };

export function stepReducer(s: StepState, a: StepAction, count: number): StepState {
  const clamp = (i: number): number => Math.max(0, Math.min(i, count - 1));
  switch (a.type) {
    case "back":
      return { ...s, index: clamp(s.index - 1) };
    case "forward":
      return { ...s, index: clamp(s.index + 1) };
    case "jump":
      return { ...s, index: clamp(a.index) };
    case "show":
      return { label: a.label, index: Math.max(0, a.index) };
  }
}

/** The same step on the other build (same journey and step, else the nearest step), as an index into `actions`. */
export function pairedStep(actions: readonly WitnessAction[], a: WitnessAction, other: Build): number | undefined {
  let best: number | undefined;
  actions.forEach((x, i) => {
    if (x.label !== other || x.journey !== a.journey) {
      return;
    }
    const prev = best === undefined ? undefined : actions[best];
    if (prev === undefined || Math.abs(x.step - a.step) < Math.abs(prev.step - a.step)) {
      best = i;
    }
  });
  return best;
}

/** A live record merged into the run; a new run of a journey and build replaces its earlier steps and frames. */
export function applyLive(run: WitnessRunData, r: LiveRecord): WitnessRunData {
  switch (r.kind) {
    case "action": {
      const { kind, ...action } = r;
      return kind === "action" ? { ...run, actions: [...run.actions, action] } : run;
    }
    case "frame":
      return { ...run, frames: [...run.frames, { ts: r.ts, url: r.url, label: r.label, journey: r.journey }] };
    case "drop":
      return { ...run, frames: run.frames.filter((f) => f.url !== r.url) };
    case "run": {
      const other = (x: { label: Build; journey: string }): boolean => x.label !== r.label || x.journey !== r.journey;
      return { viewport: r.viewport, frames: run.frames.filter(other), actions: run.actions.filter(other) };
    }
  }
}

const title = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;
const VERIFY = 5;

/** Why there are no browser frames for a case, in plain words. */
export function whyNoFrames(stages: readonly { readonly stage: string; readonly status: string }[]): string {
  const stuck = stages.findIndex((s) => s.status === "failed" || s.status === "needs_person");
  const at = stages[stuck];
  if (at !== undefined && stuck <= VERIFY) {
    return at.status === "failed"
      ? `This case stopped at ${title(at.stage)}, so the browser check didn't run yet.`
      : `This case is waiting for you at ${title(at.stage)}, so the browser check didn't run yet.`;
  }
  const verify = stages[VERIFY]?.status;
  if (verify === "skipped") {
    return "This repo has no browser journeys, so no browser check was needed.";
  }
  if (verify === "running") {
    return "The browser check is starting; frames show up here as Chromium runs.";
  }
  if (verify === "done") {
    return "The browser check left no frames for this case.";
  }
  const running = stages.find((s) => s.status === "running");
  return running === undefined
    ? "The case hasn't reached Verify yet; the browser check runs there."
    : `The case is at ${title(running.stage)}; the browser check runs during Verify.`;
}

/** Narration as the why lines read it (a log line from the stream or the read model). */
export interface WhyNarration {
  readonly ts?: string;
  readonly agent?: string;
  readonly caseId?: string | null;
  readonly event?: string;
  readonly stage?: string | null;
  readonly what?: string;
  readonly why?: string;
  readonly source?: { readonly type: string; readonly ref: string; readonly url?: string; readonly excerpt?: string };
}

export interface WhyLines {
  readonly changes: readonly { readonly text: string; readonly diff?: string; readonly file?: string }[];
  readonly prUrl?: string;
}

/** What the code change did (the Fixer's narration, with its diff excerpt) and the PR, to explain the browser check. */
export function whyLines(narration: readonly WhyNarration[]): WhyLines {
  const changes = narration.filter((n) => n.stage === "change" && n.what !== undefined && n.what !== "").map((n) => ({
    text: n.why === undefined || n.why === "" ? n.what ?? "" : `${n.what ?? ""}: ${n.why}`,
    ...(n.source?.excerpt === undefined ? {} : { diff: n.source.excerpt }),
    ...(n.source?.type === "file" ? { file: n.source.ref } : {}),
  }));
  const prUrl = narration.find((n) => n.source?.type === "pr" && n.source.url !== undefined)?.source?.url;
  return { changes, ...(prUrl === undefined ? {} : { prUrl }) };
}
