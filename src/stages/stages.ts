import type { JsonObject } from "@future-agi/omega-core";
import { commentStep, labelStep, mergeStep, postFindingsStep } from "../courier/actions.js";
import { parseFindings } from "../hunt/review.js";
import { enqueueFindingsStep } from "../hunt/repo-hunt.js";
import { DEFAULT_MAX_DIFF_LINES } from "../guard/rules.js";
import { INTEGRATION_BRANCH } from "../tools/github-port.js";
import type { CaseContext } from "./context.js";
import type { CaseEnding } from "../store/case-ending.js";
import { recordEnding } from "./ending.js";
import { NO_PROOF_WHY } from "./bug-proof.js";
import { runStageEpoch, type StageStep } from "./stage-epoch.js";
import { kindOf, narrate, optNumber, optString, output, verdictOf, type StageArgs } from "./stage-util.js";

export { change, investigate } from "./fix-stages.js";
export { currentFailingOutput, reproduce, screen, trigger } from "./early-stages.js";
export { verify } from "./verify-stage.js";
export type { StageArgs } from "./stage-util.js";

/** Diff cap from SPEC §8. */
export const MAX_DIFF_LINES = DEFAULT_MAX_DIFF_LINES;
export { INTEGRATION_BRANCH };
/** Label the Courier adds to its PRs. */
export const CREW_LABEL = "nightcrawler";

/**
 * Deliver (Courier): comment and label the PR, and merge it into night-integration only when the Cloud gate
 * passed and the promotion kernel said promote. Each is a journaled check-before-act activity. Then the
 * report entry.
 */
export async function deliver(ctx: CaseContext, args: StageArgs): Promise<JsonObject> {
  const prNumber = optNumber(args["prNumber"]) ?? 0;
  const promotion = optString(args["promotion"]) ?? "";
  const merge = prNumber > 0 && promotion === "promote" && args["cloudGatePassed"] === true;
  const steps: StageStep[] = prNumber > 0 ? prSteps(ctx, prNumber, args, merge) : reviewSteps(ctx, args);
  const epoch = await runStageEpoch(ctx, "deliver", [...steps, { id: "report-entry", kind: "compute", run: () => ({ prNumber, promotion }) }]);
  const { why, ending } = deliverOutcome(ctx, args, prNumber, merge);
  recordEnding(ctx, "Courier", "deliver", ending, why);
  narrate(ctx, "deliver", "Case written to the morning report", why, "report-entry");
  return output("deliver", merge || prNumber === 0 ? "done" : "needs_person", why, epoch, { prNumber, merged: merge });
}

/** The Hunter's COMMENT-only review on the PR a `pr_review` case is about (nothing when there are no findings). */
function reviewSteps(ctx: CaseContext, args: StageArgs): StageStep[] {
  const target = ctx.payload.target;
  const findings = parseFindings(optString(args["findings"]));
  if (ctx.payload.kind === "repo_hunt") {
    // Confirmed bugs become repo_bug cases (proof-first); suspected ones stay in the report only.
    const enqueue = ctx.ports.enqueue;
    return verdictOf(args) === "quarantine" || enqueue === undefined || findings.length === 0
      ? []
      : [enqueueFindingsStep(enqueue, ctx.payload.workspaceId, ctx.payload.repo, findings)];
  }
  if (verdictOf(args) === "quarantine" || target?.prNumber === undefined || target.sha === undefined || findings.length === 0) {
    return [];
  }
  return [postFindingsStep({ github: ctx.github, caseId: ctx.payload.caseId }, target.prNumber, target.sha, findings)];
}

/** How a case ended, and why in the Courier's words. */
interface Outcome {
  readonly why: string;
  readonly ending: CaseEnding;
}

/** A hunt that got as far as the Hunter is a review (or a hunt), never "could not reproduce". */
function deliverOutcome(ctx: CaseContext, args: StageArgs, prNumber: number, merged: boolean): Outcome {
  const kind = ctx.payload.kind;
  const hunted = (kind === "pr_review" || kind === "repo_hunt") && prNumber === 0 && verdictOf(args) !== "quarantine"
    && optString(args["noLeads"]) === undefined && (optString(args["findings"]) ?? "") !== "";
  return hunted ? reviewOutcome(args, kind) : caseOutcome(args, prNumber, merged, kindOf(ctx, args));
}

function reviewOutcome(args: StageArgs, kind: string): Outcome {
  const findings = parseFindings(optString(args["findings"]));
  const confirmed = findings.filter((f) => f.status === "confirmed").length;
  if (kind === "repo_hunt") {
    return { why: `${confirmed} proved bug(s) queued as repo_bug cases; ${findings.length - confirmed} suspected, not proven`, ending: "hunted" };
  }
  if (findings.length === 0) {
    return { why: "no review posted: the Hunter found nothing to report", ending: "reviewed" };
  }
  return { why: `review posted (event COMMENT): ${confirmed} proved finding(s), ${findings.length - confirmed} suspected`, ending: "reviewed" };
}

/** Why a `sonar_issue` or `repo_bug` case ended at Reproduce. A repo_bug without its proof never says "could not reproduce". */
const EARLY_OUTCOMES: Readonly<Record<string, Outcome>> = {
  sonar_closed: { why: "the SonarQube issue is already closed: nothing to fix", ending: "nothing_to_fix" },
  needs_proof: { why: "SonarQube calls this a bug, so it needs a failing test first: left to the bug hunt, nothing changed", ending: "needs_proof" },
  sonar_unavailable: { why: "the SonarQube issue could not be read (Needs you)", ending: "sonar_unavailable" },
  no_proof: { why: NO_PROOF_WHY, ending: "needs_proof" },
  proof_refused: { why: "fix parked, nothing ran: the proof test could not be written into the case worktree (Needs you)", ending: "parked" },
  proof_not_failing: { why: "fix parked, nothing fixed: the runs failed, but not in the proof test (Needs you)", ending: "parked" },
};

function caseOutcome(args: StageArgs, prNumber: number, merged: boolean, kind: string): Outcome {
  if (verdictOf(args) === "quarantine") {
    return { why: "quarantined by Screen: nothing from it ran (Security section, Needs you)", ending: "quarantined" };
  }
  const noLeads = optString(args["noLeads"]);
  if (noLeads !== undefined) {
    return { why: `no bug to hunt: ${noLeads}`, ending: "no_leads" };
  }
  if (args["outcome"] === "passed") {
    return { why: "could not reproduce: all test runs passed", ending: "not_reproduced" };
  }
  const early = EARLY_OUTCOMES[optString(args["outcome"]) ?? ""];
  if (early !== undefined) {
    return early;
  }
  if (args["outcome"] === "could_not_run") {
    return { why: "infra_error: the tests could not run (Needs you)", ending: "could_not_run" };
  }
  const parked = optString(args["parked"]);
  if (prNumber === 0 && parked !== undefined) {
    return { why: `fix parked, no PR opened: Needs you: ${parked}`, ending: "parked" };
  }
  if (prNumber === 0) {
    return { why: `report-only case (kind ${kind})`, ending: "report_only" };
  }
  return merged
    ? { why: `PR #${prNumber} merged into ${INTEGRATION_BRANCH}; waiting for a person to review`, ending: "fixed" }
    : {
      why: `PR #${prNumber} stays a draft (promotion: ${optString(args["promotion"]) ?? "none"}): Needs you${parked === undefined ? "" : `: ${parked}`}`,
      ending: "draft",
    };
}

function prSteps(ctx: CaseContext, prNumber: number, args: StageArgs, merge: boolean): StageStep[] {
  const d = { github: ctx.github, caseId: ctx.payload.caseId };
  const gates = optString(args["gates"]) ?? "";
  const text = merge
    ? `NightCrawler: every gate passed (${gates}); the proof receipt says promote.`
    : `NightCrawler: this fix is parked (${gates}). A person decides.`;
  const steps: StageStep[] = [commentStep(d, prNumber, "report", text, "comment"), labelStep(d, prNumber, CREW_LABEL, "add-label")];
  if (merge) {
    const headSha = optString(args["headSha"]) ?? "";
    steps.push(mergeStep(d, prNumber, headSha, { cloudGatePassed: true, promotion: "promote" }));
  }
  return steps;
}
