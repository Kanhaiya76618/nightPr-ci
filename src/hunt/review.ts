import { z } from "zod";
import { REVIEW_OUTPUT_MAX_CHARS } from "../constants.js";
import { marker, ReviewEventSchema, type ReviewEvent, type ReviewInput } from "../tools/github-port.js";
import { FindingSchema, findingMarker, type Finding } from "./finding.js";

export { ReviewEventSchema, type ReviewEvent };

/**
 * One PR review (docs/architecture.md §17.1 step 5): event is the literal "COMMENT"; a line comment per
 * confirmed finding with its failing output, Sonar rule and the lessons it used; suspected findings in one
 * collapsed section. Every finding carries its hidden marker, and findings whose marker is already on the PR
 * are dropped, so a new push never repeats one.
 */
export interface ReviewBuildInput {
  readonly caseId: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly findings: readonly Finding[];
  readonly existingMarkers: readonly string[];
}

const fence = (text: string): string => ["```", text.replaceAll("```", "'''").slice(-REVIEW_OUTPUT_MAX_CHARS), "```"].join("\n");

function commentBody(f: Finding): string {
  const rule = f.lead.source.startsWith("sonar") ? `SonarQube rule \`${f.lead.rule}\`. ` : "";
  const learned = f.lead.lessonPrs.length === 0 ? "" : `\n\nLearned from PR #${f.lead.lessonPrs.join(", #")}.`;
  return [
    `**Possible bug (proved):** ${f.lead.claim}`,
    "",
    `${rule}A new test, \`${f.proofTest ?? ""}\`, fails on this code:`,
    fence(f.failingOutput),
    `Suggested fix: make the case the test covers safe in \`${f.lead.file}\`, then keep the test as a regression test.${learned}`,
    "",
    findingMarker(f.id),
  ].join("\n");
}

export function buildReview(input: ReviewBuildInput): ReviewInput | undefined {
  const known = new Set(input.existingMarkers);
  const fresh = input.findings.filter((f) => !known.has(findingMarker(f.id)));
  const confirmed = fresh.filter((f) => f.status === "confirmed" && f.lead.line !== undefined);
  const suspected = fresh.filter((f) => f.status === "suspected");
  if (confirmed.length === 0 && suspected.length === 0) {
    return undefined;
  }
  const details = suspected.length === 0 ? [] : [
    "",
    `<details><summary>${suspected.length} suspected, not proven</summary>`,
    "",
    ...suspected.map((f) => `- \`${f.lead.file}\`: ${f.lead.claim} (${f.reason}) ${findingMarker(f.id)}`),
    "",
    "</details>",
  ];
  const body = [
    `NightCrawler looked for bugs in this PR at ${input.headSha.slice(0, 7)}: ${confirmed.length} proved with a failing test.`,
    "Proof tests stay in our evidence; nothing was pushed to your branch.",
    ...details,
    "",
    marker(input.caseId, "review"),
  ].join("\n");
  return {
    prNumber: input.prNumber, headSha: input.headSha, event: "COMMENT", body,
    comments: confirmed.map((f) => ({ path: f.lead.file, line: f.lead.line ?? 1, side: "RIGHT" as const, body: commentBody(f) })),
  };
}

/** Findings passed between workflow stages as a JSON string. */
export function parseFindings(json: string | undefined): Finding[] {
  return json === undefined || json === "" ? [] : z.array(FindingSchema).parse(JSON.parse(json));
}
