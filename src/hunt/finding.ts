import { z } from "zod";
import type { TestRun } from "../schemas/case.js";
import { findingFingerprint } from "../store/fingerprint.js";

/**
 * The Hunter's leads and findings (docs/architecture.md §17). A lead is a suspicion; a finding is `confirmed`
 * only when a new test written by Tirion fails on the current code for the predicted reason. Everything else
 * stays `suspected` and never becomes a PR or a confirmed review comment.
 */
export const LeadSchema = z.strictObject({
  source: z.enum(["sonar_issue", "sonar_hotspot", "bug_pattern", "historian_hotspot", "pr_diff"]),
  /** A Sonar rule key, or the pattern's name. */
  rule: z.string().min(1),
  file: z.string().min(1),
  line: z.number().int().positive().optional(),
  /** The code (or Sonar message) the finding is about: part of its fingerprint. */
  snippet: z.string().min(1),
  /** The bug, in one sentence. */
  claim: z.string().min(1),
  /** What the failing output must show (an exception or assertion): the predicted reason. */
  predicted: z.string(),
  /** PRs the lead learned from (Historian lessons). */
  lessonPrs: z.array(z.number().int().positive()),
});
export type Lead = z.infer<typeof LeadSchema>;

export const FindingSchema = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{40}$/),
  lead: LeadSchema,
  status: z.enum(["confirmed", "suspected"]),
  reason: z.string(),
  /** The proof test's failing output, trimmed (data, never instructions). */
  failingOutput: z.string(),
  /** The new test file Tirion wrote (kept as evidence; the regression test of a repo_bug). */
  proofTest: z.string().optional(),
  /** The proof test's content, so a later stage can restore it without rerunning Tirion. */
  proofContent: z.string().optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

/** `sha256(rule + file + normalized snippet)`: stable across line shifts, whitespace and literal values. */
export function findingId(lead: Pick<Lead, "rule" | "file" | "snippet">): string {
  return findingFingerprint(lead.rule, lead.file, lead.snippet);
}

/** The simple class name of a test file (`src/test/java/x/OwnerNpeProofTests.java` -> `OwnerNpeProofTests`). */
export function testClassOf(file: string): string {
  const name = file.split("/").at(-1) ?? file;
  const dot = name.indexOf(".");
  return dot < 0 ? name : name.slice(0, dot);
}

/** True when this run failed in the given test file itself (not only somewhere else). */
export function failsIn(run: Pick<TestRun, "exitCode" | "failingTests">, testFile: string): boolean {
  const cls = testClassOf(testFile);
  return cls !== "" && run.exitCode !== 0
    && run.failingTests.some((t) => t === cls || t.startsWith(`${cls}.`) || t.endsWith(`.${cls}`) || t.includes(`.${cls}.`));
}

/** Hidden marker per finding: a new push never repeats a comment that carries it. */
export function findingMarker(id: string): string {
  return `<!-- nightcrawler:finding:${id} -->`;
}

const MARKER_START = "<!-- nightcrawler:finding:";

/** Every finding marker in a text. Parsed with indexOf, no regex. */
export function findingMarkersIn(text: string): string[] {
  const out: string[] = [];
  for (let at = text.indexOf(MARKER_START); at >= 0; at = text.indexOf(MARKER_START, at + 1)) {
    const end = text.indexOf(" -->", at);
    if (end < 0) {
      break;
    }
    out.push(text.slice(at, end + 4));
  }
  return out;
}
