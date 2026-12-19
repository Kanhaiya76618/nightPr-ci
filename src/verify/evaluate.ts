import type { ChangeSet } from "../schemas/case.js";
import type { Lesson } from "../memory/lessons.js";

/** Gate 6: does the fix fix the root cause, stay minimal, leave tests intact, follow the conventions it was given? */
export interface EvalInput {
  readonly changeSet: ChangeSet;
  /** Files the diagnosis or the bisected culprit point at. */
  readonly suspectFiles: readonly string[];
  readonly lessons: readonly Lesson[];
  readonly maxDiffLines: number;
}

export interface EvalQuestion {
  readonly id: "root_cause" | "minimal" | "tests_intact" | "conventions";
  readonly score: number;
  readonly reason: string;
}

export interface EvalResult {
  readonly score: number;
  readonly passed: boolean;
  readonly questions: readonly EvalQuestion[];
  /** Who graded it: never the fixer (Omega's kernel refuses self-graded evidence). */
  readonly grader: string;
}

const ASSERTION_WORDS = ["assert", "expect(", "verify(", "andExpect"];
const isTestFile = (p: string): boolean => p.includes("/test/") || p.startsWith("test/");
const base = (p: string): string => p.split("/").at(-1) ?? p;

/**
 * The local, deterministic eval (no model). It answers the four questions from docs/architecture.md §5, each
 * 0 or 1 (minimal is graded), and passes at `minScore`. A weakened test always fails the eval.
 */
export function evaluateFix(input: EvalInput, minScore: number): EvalResult {
  const { files } = input.changeSet;
  const lines = files.reduce((n, f) => n + f.added + f.removed, 0);
  const suspects = new Set(input.suspectFiles.map(base));
  const touchesSuspect = suspects.size === 0 || files.some((f) => suspects.has(base(f.path)));
  const weakened = files.some((f) => isTestFile(f.path) && f.status !== "A" && f.removed > 0);
  const addedAssertsOnly = files.filter((f) => isTestFile(f.path)).every((f) => (f.addedLines ?? []).every((l) => !l.includes("@Disabled") && !l.includes("@Ignore")));
  const lessonFiles = new Set(input.lessons.flatMap((l) => l.files).map(base));
  const followsLessons = lessonFiles.size === 0 || files.some((f) => lessonFiles.has(base(f.path)));
  const questions: EvalQuestion[] = [
    { id: "root_cause", score: touchesSuspect ? 1 : 0, reason: touchesSuspect ? "changes a file the diagnosis points at" : "changes none of the files the diagnosis points at" },
    { id: "minimal", score: lines <= input.maxDiffLines / 4 ? 1 : lines <= input.maxDiffLines ? 0.5 : 0, reason: `${lines} changed lines` },
    {
      id: "tests_intact",
      score: !weakened && addedAssertsOnly ? 1 : 0,
      reason: weakened ? "removes lines from an existing test" : addedAssertsOnly ? "no test weakened" : "disables a test",
    },
    { id: "conventions", score: followsLessons ? 1 : 0.5, reason: followsLessons ? "in line with the lessons it was given" : "touches no file the lessons name" },
  ];
  const score = questions.reduce((n, q) => n + q.score, 0) / questions.length;
  const testsOk = questions.find((q) => q.id === "tests_intact")?.score === 1;
  return { score, passed: score >= minScore && testsOk, questions, grader: "nightcrawler-eval" };
}

/** True when a removed line from a test file held an assertion (shown in the eval reason, M4 uses it too). */
export function removesAssertion(removedLines: readonly string[]): boolean {
  return removedLines.some((l) => ASSERTION_WORDS.some((w) => l.includes(w)));
}
