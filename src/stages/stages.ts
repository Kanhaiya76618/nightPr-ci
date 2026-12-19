import type { JsonObject } from "@future-agi/omega-core";
import { DEFAULT_MAX_DIFF_LINES } from "../guard/rules.js";
import { caseBranch, marker } from "../tools/github-port.js";
import type { CaseContext } from "./context.js";
import { runStageEpoch, type StageStep } from "./stage-epoch.js";
import { narrate, optNumber, optString, output, verdictOf, type StageArgs } from "./stage-util.js";

export { change, investigate } from "./fix-stages.js";
export { reproduce, screen, trigger } from "./early-stages.js";
export type { StageArgs } from "./stage-util.js";

/** Diff cap from SPEC §8. */
export const MAX_DIFF_LINES = DEFAULT_MAX_DIFF_LINES;
/** Branch every draft PR targets. */
export const INTEGRATION_BRANCH = "night-integration";
/** Label the Courier adds to its PRs. */
export const CREW_LABEL = "nightcrawler";

export async function verify(ctx: CaseContext, args: StageArgs): Promise<JsonObject> {
  const headSha = optString(args["headSha"]);
  if (verdictOf(args) === "quarantine" || headSha === undefined) {
    return output("verify", "skipped", "no change to verify", undefined, { prNumber: 0 });
  }
  const diffLines = optNumber(args["diffLines"]) ?? 0;
  const runs: StageStep[] = ctx.fixture.case.verify.runs.map((run, i) => ({
    id: `test-run-${i + 1}`,
    kind: "activity",
    run: () => {
      if (run.exitCode !== 0) {
        throw new Error(`tests failed on the fix (run ${i + 1})`);
      }
      return { ...run };
    },
  }));
  const epoch = await runStageEpoch(ctx, "verify", [
    {
      id: "guard-recheck",
      kind: "compute",
      run: () => {
        if (diffLines > ctx.policy.maxDiffLines) {
          throw new Error(`diff has ${diffLines} lines; the cap is ${ctx.policy.maxDiffLines}`);
        }
        return { diffLines };
      },
    },
    ...runs,
    ...publishSteps(ctx, headSha),
  ]);
  const pr = epoch.results["open-draft-pr"];
  const prNumber = typeof pr === "object" && pr !== null && !Array.isArray(pr) ? optNumber(pr["prNumber"]) ?? 0 : 0;
  narrate(ctx, "verify", `Draft PR #${prNumber} open to ${INTEGRATION_BRANCH}`, "guard and tests x3 passed first", "open-draft-pr");
  return output("verify", "done", "guard and tests x3 passed; draft PR open", epoch, { prNumber });
}

/** Push, then open the draft PR: each an activity with its own check-before-act read. */
function publishSteps(ctx: CaseContext, headSha: string): StageStep[] {
  const branch = caseBranch(ctx.payload.caseId);
  const gh = ctx.github;
  return [
    {
      id: "push",
      kind: "activity",
      run: async (): Promise<JsonObject> => {
        if ((await gh.remoteBranchSha(branch)) === headSha) {
          return { branch, sha: headSha, idempotentSkip: true };
        }
        await gh.push(branch, headSha);
        return { branch, sha: headSha };
      },
    },
    {
      id: "open-draft-pr",
      kind: "activity",
      run: async (): Promise<JsonObject> => {
        const existing = await gh.findOpenPrByHead(branch);
        if (existing !== undefined) {
          return { prNumber: existing, idempotentSkip: true };
        }
        const body = marker(ctx.payload.caseId, "pr");
        const prNumber = await gh.openDraftPR({ head: branch, base: INTEGRATION_BRANCH, title: ctx.payload.title, body });
        return { prNumber };
      },
    },
  ];
}

/** Comment and label the PR (check-before-act each), or explain why there is none, then the report entry. */
export async function deliver(ctx: CaseContext, args: StageArgs): Promise<JsonObject> {
  const prNumber = optNumber(args["prNumber"]) ?? 0;
  const steps: StageStep[] = prNumber > 0 ? prSteps(ctx, prNumber) : [];
  const epoch = await runStageEpoch(ctx, "deliver", [...steps, { id: "report-entry", kind: "compute", run: () => ({ prNumber }) }]);
  const why = deliverWhy(args, prNumber);
  narrate(ctx, "deliver", "Case written to the morning report", why, "report-entry");
  return output("deliver", "done", why, epoch, { prNumber });
}

function deliverWhy(args: StageArgs, prNumber: number): string {
  if (verdictOf(args) === "quarantine") {
    return "quarantined by Screen: nothing from it ran (Security section, Needs you)";
  }
  if (args["outcome"] === "passed") {
    return "could not reproduce: all test runs passed";
  }
  return prNumber > 0 ? `PR #${prNumber} commented and labelled` : "report-only case";
}

function prSteps(ctx: CaseContext, prNumber: number): StageStep[] {
  const gh = ctx.github;
  const note = marker(ctx.payload.caseId, "report");
  return [
    {
      id: "comment",
      kind: "activity",
      run: async (): Promise<JsonObject> => {
        if (await gh.hasComment(prNumber, note)) {
          return { idempotentSkip: true };
        }
        await gh.comment(prNumber, `${note}\nNightCrawler: tests x3 passed on this fix (replay run).`);
        return { commented: prNumber };
      },
    },
    {
      id: "add-label",
      kind: "activity",
      run: async (): Promise<JsonObject> => {
        if (await gh.hasLabel(prNumber, CREW_LABEL)) {
          return { idempotentSkip: true };
        }
        await gh.addLabel(prNumber, CREW_LABEL);
        return { labelled: prNumber };
      },
    },
  ];
}
