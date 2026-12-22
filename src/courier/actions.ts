import type { JsonObject } from "@future-agi/omega-core";
import { checkBranch } from "../guard/rules.js";
import type { Finding } from "../hunt/finding.js";
import { buildReview } from "../hunt/review.js";
import type { StageStep } from "../stages/stage-epoch.js";
import { INTEGRATION_BRANCH, marker, type GithubPort } from "../tools/github-port.js";
import { maskTokens } from "../tools/masked-tail.js";
import { isUntouched, sameBody, sealBody } from "./pr-body.js";

/**
 * The Courier: the only crew member with GitHub write access, and only for the actions in SPEC §8. Each action
 * is a journaled activity (`StageStep`) whose handler first reads GitHub (check-before-act), so a crash in the
 * gap between "GitHub said yes" and "the journal says succeeded" never repeats it.
 */
export interface CourierDeps {
  readonly github: GithubPort;
  readonly caseId: string;
}

const skip = (extra: JsonObject): JsonObject => ({ ...extra, idempotentSkip: true });

/** Push a new commit to a `nightcrawler/*` branch (never force; a retry adds a commit). */
export function pushStep(d: CourierDeps, branch: string, sha: string, id = "push"): StageStep {
  return {
    id,
    kind: "activity",
    run: async () => {
      const refused = checkBranch(branch);
      if (refused !== undefined || branch === INTEGRATION_BRANCH) {
        throw new Error(`push refused: ${refused?.detail ?? "night-integration only takes merges"}`);
      }
      if ((await d.github.remoteBranchSha(branch)) === sha) {
        return skip({ branch, sha });
      }
      await d.github.push(branch, sha);
      return { branch, sha };
    },
  };
}

/** Open a draft PR into night-integration; reuse the open PR with the same head. */
export function openDraftPrStep(d: CourierDeps, input: { head: string; title: string; body: string }, id = "open-draft-pr"): StageStep {
  return {
    id,
    kind: "activity",
    run: async () => {
      const existing = await d.github.findOpenPrByHead(input.head);
      if (existing !== undefined) {
        return skip({ prNumber: existing });
      }
      const body = sealBody(d.caseId, input.body);
      return { prNumber: await d.github.openDraftPR({ head: input.head, base: INTEGRATION_BRANCH, title: maskTokens(input.title), body }) };
    },
  };
}

/**
 * Put the final gate results in the body of our own PR (some gates only run once the PR exists). A body that a person
 * edited is left as it is.
 */
export function updatePrBodyStep(d: CourierDeps, prNumber: number, text: string, id = "update-pr-body"): StageStep {
  return {
    id,
    kind: "activity",
    run: async () => {
      const body = sealBody(d.caseId, text);
      const current = (await d.github.prBody(prNumber)) ?? "";
      if (sameBody(current, body)) {
        return skip({ prNumber });
      }
      if (!isUntouched(d.caseId, current)) {
        return skip({ prNumber, editedByPerson: true });
      }
      await d.github.updatePrBody(prNumber, body);
      return { prNumber };
    },
  };
}

/** One comment per case and action, found again by its hidden marker. */
export function commentStep(d: CourierDeps, issueNumber: number, action: string, text: string, id = `comment-${action}`): StageStep {
  const note = marker(d.caseId, action);
  return {
    id,
    kind: "activity",
    run: async () => {
      if (await d.github.hasComment(issueNumber, note)) {
        return skip({ issueNumber });
      }
      await d.github.comment(issueNumber, `${note}\n${text}`);
      return { issueNumber };
    },
  };
}

export function labelStep(d: CourierDeps, issueNumber: number, label: string, id = `label-${label}`): StageStep {
  return {
    id,
    kind: "activity",
    run: async () => {
      if (await d.github.hasLabel(issueNumber, label)) {
        return skip({ issueNumber, label });
      }
      await d.github.addLabel(issueNumber, label);
      return { issueNumber, label };
    },
  };
}

export function openIssueStep(d: CourierDeps, action: string, title: string, body: string, id = `issue-${action}`): StageStep {
  const note = marker(d.caseId, action);
  return {
    id,
    kind: "activity",
    run: async () => {
      const existing = await d.github.findIssueByMarker(note);
      if (existing !== undefined) {
        return skip({ issueNumber: existing });
      }
      return { issueNumber: await d.github.openIssue({ title, body: `${body}\n\n${note}` }) };
    },
  };
}

export interface ReviewRequest {
  readonly prNumber: number;
  readonly headSha: string;
  readonly body: string;
  readonly comments: readonly { readonly path: string; readonly line: number; readonly body: string }[];
}

/** A PR review whose event is always the literal "COMMENT"; one per head SHA. */
export function postReviewStep(d: CourierDeps, review: ReviewRequest, id = "post-review"): StageStep {
  const note = marker(d.caseId, "review");
  return {
    id,
    kind: "activity",
    run: async () => {
      if (await d.github.hasReview(review.prNumber, review.headSha, note)) {
        return skip({ prNumber: review.prNumber });
      }
      await d.github.postReview({ ...review, event: "COMMENT", body: `${review.body}\n\n${note}` });
      return { prNumber: review.prNumber };
    },
  };
}

/**
 * The Hunter's review of an outside PR: event "COMMENT" only, one per head SHA (case marker), and findings
 * whose marker is already on the PR (from an earlier push) are dropped before anything is sent.
 */
export function postFindingsStep(d: CourierDeps, prNumber: number, headSha: string, findings: readonly Finding[], id = "post-review"): StageStep {
  return {
    id,
    kind: "activity",
    run: async () => {
      if (await d.github.hasReview(prNumber, headSha, marker(d.caseId, "review"))) {
        return skip({ prNumber, posted: 0 });
      }
      const review = buildReview({ caseId: d.caseId, prNumber, headSha, findings, existingMarkers: await d.github.reviewMarkers(prNumber) });
      if (review === undefined) {
        return skip({ prNumber, posted: 0 });
      }
      await d.github.postReview(review);
      return { prNumber, posted: review.comments.length };
    },
  };
}

export interface MergePreconditions {
  /** The SonarQube Cloud PR gate passed at this head SHA. */
  readonly cloudGatePassed: boolean;
  /** Omega's promotion kernel said promote. */
  readonly promotion: "promote" | "reject" | "needs_human" | string;
}

/**
 * Merge into night-integration, the only merge that exists. Refused unless the Cloud gate passed and the
 * promotion kernel said promote; skipped when the head SHA is already an ancestor of the branch.
 */
export function mergeStep(d: CourierDeps, prNumber: number, headSha: string, pre: MergePreconditions, id = "merge-night-integration"): StageStep {
  return {
    id,
    kind: "activity",
    run: async () => {
      if (!pre.cloudGatePassed || pre.promotion !== "promote") {
        throw new Error(`merge refused: cloud gate ${pre.cloudGatePassed ? "passed" : "not passed"}, promotion ${pre.promotion}`);
      }
      if (await d.github.isAncestor(headSha, INTEGRATION_BRANCH)) {
        return skip({ prNumber, headSha });
      }
      await d.github.mergeIntoNightIntegration(prNumber, headSha);
      return { prNumber, headSha };
    },
  };
}
