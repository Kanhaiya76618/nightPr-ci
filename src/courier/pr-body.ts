import { createHash } from "node:crypto";
import { PR_BODY_INLINE_MAX_CHARS, REVIEW_OUTPUT_MAX_CHARS } from "../constants.js";
import { isTestPath } from "../hunt/leads.js";
import type { Lesson } from "../memory/lessons.js";
import type { ChangeSet } from "../schemas/case.js";
import { marker } from "../tools/github-port.js";
import { maskTokens } from "../tools/masked-tail.js";
import type { GateResult } from "../verify/promotion.js";
import type { SonarIssueRef } from "../verify/sonar-issue.js";

/**
 * The body of a case's draft PR, for the person who reviews it. Everything that comes from the repository, its tests,
 * SonarQube or a model is data: it only appears inside a code span or a fenced block, so it can't mention anyone,
 * link anywhere, add a heading or fake one of our hidden markers. Secrets are masked before anything is cut to size.
 */
export interface PrBodyInput {
  readonly caseId: string;
  readonly title: string;
  readonly sonarIssue?: SonarIssueRef | undefined;
  readonly failingTests: readonly string[];
  readonly failingOutput: string;
  readonly rootCause: string;
  readonly culprit?: { readonly sha: string; readonly message: string } | undefined;
  /** The change that was pushed. */
  readonly changeSet: ChangeSet;
  readonly gates: readonly GateResult[];
  /** Gates that only run once the PR exists. */
  readonly pending?: readonly GateResult["id"][];
  readonly lessons: readonly Lesson[];
  /** The verdict, once there is one (`parked` is empty when nothing holds the fix back). */
  readonly decision?: { readonly promotion: string; readonly parked: string };
  /** The gates belong to a second attempt whose change was not pushed. */
  readonly retryNotPushed?: boolean;
  /** A repo_bug: the bug hunt's proof test, kept as the regression test. */
  readonly regressionTest?: { readonly path: string; readonly claim: string } | undefined;
}

const GATE_NAMES: Readonly<Record<GateResult["id"], string>> = {
  guard: "Guard", tests_x3: "Tests ×3", witness: "Witness (Chromium)", sonar_check: "Sonar check",
  sonar_issue: "SonarQube issue gone", cloud_gate: "SonarQube Cloud gate", eval: "Eval",
};

/** Masked, and unable to open an HTML comment (our markers are HTML comments). */
const safe = (text: string): string => maskTokens(text).replaceAll("<!--", "< !--");

/** One line of data in a code span. */
function inline(text: string): string {
  const line = safe(text).split(/\s+/).filter((w) => w !== "").join(" ").replaceAll("`", "'");
  const cut = line.length > PR_BODY_INLINE_MAX_CHARS ? `${line.slice(0, PR_BODY_INLINE_MAX_CHARS)}…` : line;
  return `\`${cut === "" ? "(none)" : cut}\``;
}

/** Several lines of data in a fenced block (the end is kept: Maven's results are there). */
function block(text: string): string[] {
  return ["```", safe(text).replaceAll("```", "'''").slice(-REVIEW_OUTPUT_MAX_CHARS), "```"];
}

function whatFailed(input: PrBodyInput): string[] {
  const issue = input.sonarIssue;
  return [
    "### What failed",
    issue === undefined ? inline(input.title) : `An open SonarQube issue: ${inline(issue.rule)} in ${inline(issue.file)}.`,
    ...input.failingTests.map((t) => `- ${inline(t)}`),
    ...(input.failingOutput.trim() === "" ? [] : ["", ...block(input.failingOutput)]),
  ];
}

function rootCause(input: PrBodyInput): string[] {
  const culprit = input.culprit;
  return [
    "### Root cause",
    inline(input.rootCause),
    ...(culprit === undefined ? [] : ["", `First bad commit: ${inline(culprit.sha.slice(0, 7))} ${inline(culprit.message)}`]),
  ];
}

function changes(input: PrBodyInput): string[] {
  const tests = input.changeSet.files.filter((f) => f.status === "A" && isTestPath(f.path));
  const none = input.sonarIssue === undefined ? "No new test was added." : "No new test was added: the open SonarQube issue is the proof.";
  return [
    "### What changed",
    ...input.changeSet.files.map((f) => `- ${inline(f.path)} (+${f.added} −${f.removed})`),
    "",
    "### New test",
    ...(tests.length === 0 ? [none] : tests.map((f) => `- ${inline(f.path)}`)),
  ];
}

function regression(input: PrBodyInput): string[] {
  const test = input.regressionTest;
  return test === undefined ? [] : [
    "### Regression test",
    `${inline(test.path)} was written by the nightly bug hunt to prove this bug: it failed on the base commit, and it must pass with this fix. The bug (data): ${inline(test.claim)}`,
  ];
}

function gates(input: PrBodyInput): string[] {
  const decision = input.decision;
  return [
    "### Gates",
    ...(input.retryNotPushed === true ? ["These results are for a second attempt that was not pushed; this PR still has the first one.", ""] : []),
    ...input.gates.map((g) => `- **${GATE_NAMES[g.id]}**: ${g.status} (${inline(g.detail)})`),
    ...(input.pending ?? []).map((id) => `- **${GATE_NAMES[id]}**: not finished yet`),
    ...(decision === undefined ? [] : ["", `Promotion decision: ${inline(decision.promotion)}.${decision.parked === "" ? "" : ` Waiting for a person: ${inline(decision.parked)}`}`]),
  ];
}

function learned(lessons: readonly Lesson[]): string[] {
  return lessons.length === 0 ? [] : ["### Learned from", ...lessons.map((l) => `- PR #${l.sourcePrs.join(", #")}: ${inline(l.text)}`)];
}

export function buildPrBody(input: PrBodyInput): string {
  const sections = [whatFailed(input), rootCause(input), changes(input), regression(input), gates(input), learned(input.lessons)].filter((s) => s.length > 0);
  return [
    `NightCrawler draft fix for case ${inline(input.caseId)}.`,
    ...sections.map((s) => s.join("\n")),
    "**Only a person merges into main.** NightCrawler can only merge this into `night-integration`, after its gates pass.",
  ].join("\n\n");
}

const normalized = (body: string): string => body.replaceAll("\r\n", "\n").trim();
const digest = (text: string): string => createHash("sha256").update(normalized(text)).digest("hex").slice(0, 16);

/** The body as sent: the case's hidden marker, and a digest that shows later whether a person edited the text. */
export function sealBody(caseId: string, body: string): string {
  return `${body}\n\n${marker(caseId, "pr")}\n${marker(caseId, `body:${digest(body)}`)}`;
}

export function sameBody(a: string, b: string): boolean {
  return normalized(a) === normalized(b);
}

/** True when the body is exactly one we wrote. */
export function isUntouched(caseId: string, current: string): boolean {
  const text = normalized(current);
  const at = text.lastIndexOf(marker(caseId, "pr"));
  return at >= 0 && sameBody(text, sealBody(caseId, text.slice(0, at).trimEnd()));
}
