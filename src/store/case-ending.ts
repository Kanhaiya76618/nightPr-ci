/**
 * How a case ended. Deliver records it as a `case.meta` line (`ending`, `endingWhy`); the read model turns it into the
 * case's status, so a case that fixed nothing never shows as Passed.
 */
export const CASE_ENDINGS = [
  "fixed", "draft", "parked", "quarantined", "not_reproduced", "nothing_to_fix", "needs_proof", "no_leads",
  "could_not_run", "sonar_unavailable", "reviewed", "hunted", "report_only",
] as const;
export type CaseEnding = (typeof CASE_ENDINGS)[number];

/** Case statuses of a case that ended without a fix and needs nobody. */
export const ENDED_STATUSES = ["not_reproduced", "nothing_to_fix", "no_leads", "reviewed", "report_only"] as const;
export type EndedStatus = (typeof ENDED_STATUSES)[number];

const STATUS: Readonly<Record<CaseEnding, "done" | "needs_person" | EndedStatus>> = {
  fixed: "done",
  draft: "needs_person",
  parked: "needs_person",
  quarantined: "needs_person",
  could_not_run: "needs_person",
  sonar_unavailable: "needs_person",
  not_reproduced: "not_reproduced",
  nothing_to_fix: "nothing_to_fix",
  no_leads: "no_leads",
  reviewed: "reviewed",
  needs_proof: "report_only",
  hunted: "report_only",
  report_only: "report_only",
};

export function caseStatusOf(ending: CaseEnding): "done" | "needs_person" | EndedStatus {
  return STATUS[ending];
}

/** The start of the Courier's reason for each ending (src/stages/stages.ts writes them). */
const WHY_PREFIXES: readonly (readonly [string, CaseEnding])[] = [
  ["quarantined by Screen", "quarantined"],
  ["no bug to hunt", "no_leads"],
  ["could not reproduce", "not_reproduced"],
  ["the SonarQube issue is already closed", "nothing_to_fix"],
  ["SonarQube calls this a bug", "needs_proof"],
  ["no proof test came with this repo_bug case", "needs_proof"],
  ["the SonarQube issue could not be read", "sonar_unavailable"],
  ["infra_error", "could_not_run"],
  ["fix parked", "parked"],
  ["review posted", "reviewed"],
  ["report-only case", "report_only"],
];

/**
 * The ending of a case whose night log predates the recorded `ending`: read from the reason Deliver narrated (the
 * Courier's own words for that outcome; never the case title). Anything unknown is report-only, never fixed.
 */
export function endingFromWhy(why: string): CaseEnding {
  const known = WHY_PREFIXES.find(([prefix]) => why.startsWith(prefix));
  if (known !== undefined) {
    return known[1];
  }
  if (/^PR #\d+ merged into /.test(why)) {
    return "fixed";
  }
  if (/^PR #\d+ stays a draft/.test(why)) {
    return "draft";
  }
  return /^\d+ proved bug\(s\) queued/.test(why) ? "hunted" : "report_only";
}
