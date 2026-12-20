import type { LogLine } from "../log-model.js";
import { STATUS_META, toStatus, titleCase } from "../stage-cell.js";

/**
 * The case page as data, read like a CI tool: one status word, each stage's steps with their own status, the row
 * selected by default, the failure summary from the real test log, active time and the case's title. Pure.
 */
export function statusWord(status: string): string {
  return STATUS_META[toStatus(status)].label;
}

export interface Step {
  readonly id: string;
  readonly status: "done" | "failed" | "running" | "cancelled";
  readonly durationMs?: number;
  /** A test run's exit code, from its journaled result. */
  readonly exitCode?: number;
}

const EXIT_CODE = /"exitCode":\s*(-?\d+)/;

/** A stage's steps from the night log: the last run of each step; a test run that exited non-zero failed. */
export function stageSteps(lines: readonly LogLine[], caseId: string, stage: string, stageStatus: string, nowMs: number): Step[] {
  const order: string[] = [];
  const started = new Map<string, number>();
  const done = new Map<string, { at: number; detail: string }>();
  for (const l of lines) {
    if (l.caseId !== caseId || l.stage !== stage || l.step === null) {
      continue;
    }
    if (!order.includes(l.step)) {
      order.push(l.step);
    }
    if (l.event === "step.started") {
      started.set(l.step, Date.parse(l.ts));
      done.delete(l.step);
    } else if (l.event === "step.finished") {
      done.set(l.step, { at: Date.parse(l.ts), detail: l.detail });
    }
  }
  return order.map((id): Step => {
    const from = started.get(id);
    const end = done.get(id);
    if (end !== undefined) {
      const code = EXIT_CODE.exec(end.detail)?.[1];
      const exitCode = code === undefined ? undefined : Number(code);
      return {
        id, status: exitCode !== undefined && exitCode !== 0 ? "failed" : "done",
        ...(from === undefined ? {} : { durationMs: end.at - from }), ...(exitCode === undefined ? {} : { exitCode }),
      };
    }
    if (stageStatus === "running") {
      return { id, status: "running", ...(from === undefined ? {} : { durationMs: nowMs - from }) };
    }
    return { id, status: stageStatus === "failed" ? "failed" : "cancelled" };
  });
}

export interface Selection {
  readonly stage: string;
  readonly step?: string;
}

const STUCK = new Set(["failed", "needs_person"]);

/** A failed row is selected by default: a failed stage, else the first failed step; else the current stage. */
export function defaultSelection(stages: readonly { readonly stage: string; readonly status: string }[], steps: (stage: string) => readonly Step[]): Selection {
  const pick = (stage: string): Selection => {
    const all = steps(stage);
    const failed = all.find((s) => s.status === "failed");
    const step = failed ?? all.at(-1);
    return step === undefined ? { stage } : { stage, step: step.id };
  };
  const stuck = stages.find((s) => STUCK.has(s.status));
  if (stuck !== undefined) {
    return pick(stuck.stage);
  }
  const withFailure = stages.find((s) => steps(s.stage).some((x) => x.status === "failed"));
  if (withFailure !== undefined) {
    return pick(withFailure.stage);
  }
  const current = stages.find((s) => s.status === "running") ?? [...stages].reverse().find((s) => s.status !== "pending") ?? stages[0];
  return current === undefined ? { stage: "trigger" } : pick(current.stage);
}

const ERROR_LINE = /\[ERROR\]|\bERROR\b|\bFAIL(ED|URE)?\b|Exception|\bError:|✕/;

export const isErrorLine = (text: string): boolean => ERROR_LINE.test(text);

/** The first error line (1-based), or undefined. */
export function firstErrorLine(lines: readonly string[]): number | undefined {
  const i = lines.findIndex(isErrorLine);
  return i < 0 ? undefined : i + 1;
}

export interface FailureSummary {
  readonly headline: string;
  readonly classes: readonly string[];
  readonly tests: readonly { readonly name: string; readonly line: number }[];
}

const MAVEN_ERROR = "[ERROR]";

/** A failing test id on a Maven Surefire line: `[ERROR]   OwnerControllerTests.testFoo:42 ...`. Parsed by hand. */
function testIdOf(raw: string): string | undefined {
  const line = raw.trim();
  if (!line.startsWith(MAVEN_ERROR)) {
    return undefined;
  }
  const token = line.slice(MAVEN_ERROR.length).trim().split(/\s/)[0] ?? "";
  const id = token.includes(":") ? token.slice(0, token.indexOf(":")) : token;
  const dot = id.lastIndexOf(".");
  return dot > 0 && dot < id.length - 1 && !id.includes("/") && /^[A-Za-z_$][\w$.]*$/.test(id) ? id : undefined;
}

/** "12 tests failed in OwnerControllerTests" with each test and its line, from the real log; undefined if nothing parses. */
export function failureSummary(output: string): FailureSummary | undefined {
  const tests: { name: string; line: number }[] = [];
  output.split("\n").forEach((raw, i) => {
    const name = testIdOf(raw);
    if (name !== undefined && !tests.some((t) => t.name === name)) {
      tests.push({ name, line: i + 1 });
    }
  });
  if (tests.length === 0) {
    return undefined;
  }
  const classes = [...new Set(tests.map((t) => {
    const cls = t.name.slice(0, t.name.lastIndexOf("."));
    return cls.slice(cls.lastIndexOf(".") + 1);
  }))];
  const n = tests.length;
  const where = classes.length === 1 ? classes[0] : `${classes.length} classes`;
  return { headline: `${n} ${n === 1 ? "test" : "tests"} failed in ${where}`, classes, tests };
}

/** The case's title from its real failure ("OwnerControllerTests failing on night-integration"), else its own title. */
export function caseTitle(c: { readonly title: string; readonly ref?: string }, summary: FailureSummary | undefined): string {
  if (summary === undefined || summary.classes.length === 0) {
    return c.title;
  }
  const what = summary.classes.length <= 2 ? summary.classes.join(", ") : `${summary.classes.length} test classes`;
  return c.ref === undefined ? `${what} failing` : `${what} failing on ${c.ref}`;
}

const ENDS = new Set(["case.completed", "case.failed", "case.live_failed", "case.needs_person", "case.stopped"]);

/**
 * Time actually spent working: each stage run from start to end, over every attempt. A run cut by a crash counts
 * up to the last line before the next lease, never the dead time in between.
 */
export function activeTime(lines: readonly LogLine[], caseId: string, nowMs: number): { ms: number; attempts: number } {
  let ms = 0;
  let attempts = 0;
  let last = 0;
  let ended = false;
  const open = new Map<string, number>();
  const closeAll = (at: number): void => {
    open.forEach((from) => {
      ms += Math.max(0, at - from);
    });
    open.clear();
  };
  for (const l of lines) {
    if (l.caseId !== caseId) {
      continue;
    }
    const t = Date.parse(l.ts);
    if (l.event === "case.leased") {
      closeAll(last);
      attempts += 1;
      ended = false;
    } else if (l.event === "stage.started" && l.stage !== null) {
      open.set(l.stage, t);
    } else if ((l.event === "stage.finished" || l.event === "stage.failed") && l.stage !== null) {
      const from = open.get(l.stage);
      ms += from === undefined ? 0 : Math.max(0, t - from);
      open.delete(l.stage);
    } else if (ENDS.has(l.event)) {
      closeAll(t);
      ended = true;
    }
    last = t;
  }
  closeAll(ended ? last : nowMs);
  return { ms, attempts };
}

/** "Resumed after restart at 16:18, skipped 2 stages and 9 steps", from the worker's resume line. */
export function resumeRow(lines: readonly LogLine[], caseId: string): string | undefined {
  const r = [...lines].reverse().find((l) => l.caseId === caseId && l.event === "case.resumed");
  if (r === undefined) {
    return undefined;
  }
  const stages = /Skipped (\d+) finished stages?/.exec(r.detail)?.[1];
  const steps = /and (\d+) finished steps?/.exec(r.detail)?.[1];
  const skipped = stages === undefined ? "" : `, skipped ${stages} ${stages === "1" ? "stage" : "stages"}${steps === undefined ? "" : ` and ${steps} ${steps === "1" ? "step" : "steps"}`}`;
  const d = new Date(r.ts);
  return `Resumed after restart at ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}${skipped}`;
}

/** The night-log lines of one step (or a stage without steps) as log text, oldest first. */
export function stepLogLines(lines: readonly LogLine[], caseId: string, stage: string, step: string | undefined): { text: string; ts: string }[] {
  return lines
    .filter((l) => l.caseId === caseId && l.stage === stage && (step === undefined || l.step === step))
    .map((l) => ({ ts: l.ts, text: `${l.event}${l.what === undefined ? "" : `  ${l.what}`}${l.detail === "" || l.detail === l.what ? "" : `  ${l.detail}`}` }));
}

export const stageName = titleCase;
