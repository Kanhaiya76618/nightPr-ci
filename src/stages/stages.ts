import type { JsonObject } from "@future-agi/omega-core";
import { commentStep, labelStep, mergeStep, postFindingsStep } from "../courier/actions.js";
import { parseFindings } from "../hunt/review.js";
import { enqueueFindingsStep } from "../hunt/repo-hunt.js";
import { DEFAULT_MAX_DIFF_LINES } from "../guard/rules.js";
import { INTEGRATION_BRANCH } from "../tools/github-port.js";
import type { CaseContext } from "./context.js";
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
  const why = steps.length > 0 && prNumber === 0 ? reviewWhy(args, ctx.payload.kind) : deliverWhy(args, prNumber, merge, kindOf(ctx, args));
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

function reviewWhy(args: StageArgs, kind: string): string {
  const findings = parseFindings(optString(args["findings"]));
  const confirmed = findings.filter((f) => f.status === "confirmed").length;
  if (kind === "repo_hunt") {
    return `${confirmed} proved bug(s) queued as repo_bug cases; ${findings.length - confirmed} suspected, not proven`;
  }
  return `review posted (event COMMENT): ${confirmed} proved finding(s), ${findings.length - confirmed} suspected`;
}

/** Why a `sonar_issue` case ended at Reproduce. */
const SONAR_OUTCOMES: Readonly<Record<string, string>> = {
  sonar_closed: "the SonarQube issue is already closed: nothing to fix",
  needs_proof: "SonarQube calls this a bug, so it needs a failing test first: left to the bug hunt, nothing changed",
  sonar_unavailable: "the SonarQube issue could not be read (Needs you)",
};

function deliverWhy(args: StageArgs, prNumber: number, merged: boolean, kind: string): string {
  if (verdictOf(args) === "quarantine") {
    return "quarantined by Screen: nothing from it ran (Security section, Needs you)";
  }
  const noLeads = optString(args["noLeads"]);
  if (noLeads !== undefined) {
    return `no bug to hunt: ${noLeads}`;
  }
  if (args["outcome"] === "passed") {
    return "could not reproduce: all test runs passed";
  }
  const sonar = SONAR_OUTCOMES[optString(args["outcome"]) ?? ""];
  if (sonar !== undefined) {
    return sonar;
  }
  if (args["outcome"] === "could_not_run") {
    return "infra_error: the tests could not run (Needs you)";
  }
  const parked = optString(args["parked"]);
  if (prNumber === 0 && parked !== undefined) {
    return `fix parked, no PR opened: Needs you: ${parked}`;
  }
  if (prNumber === 0) {
    return `report-only case (kind ${kind})`;
  }
  return merged
    ? `PR #${prNumber} merged into ${INTEGRATION_BRANCH}; waiting for a person to review`
    : `PR #${prNumber} stays a draft (promotion: ${optString(args["promotion"]) ?? "none"}): Needs you${parked === undefined ? "" : `: ${parked}`}`;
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
