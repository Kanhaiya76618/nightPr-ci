import { z } from "zod";

/**
 * The GitHub actions the crew may take (SPEC §8), each paired with the read it needs for check-before-act.
 * Merge to main, approve, request-changes, force-push and branch deletion have no method here, on purpose.
 */
export interface GithubPort {
  /** Check-before-act for `openDraftPR`: an open PR whose head is this branch. */
  findOpenPrByHead(head: string): Promise<number | undefined>;
  openDraftPR(input: { head: string; base: string; title: string; body: string }): Promise<number>;
  /** Check-before-act for `updatePrBody`: the PR's body as it is now. */
  prBody(prNumber: number): Promise<string | undefined>;
  /** Replace the body of our own case PR (`nightcrawler/*` into night-integration). Changes nothing else on it. */
  updatePrBody(prNumber: number, body: string): Promise<void>;
  /** Check-before-act for a push: the remote branch's head SHA. */
  remoteBranchSha(branch: string): Promise<string | undefined>;
  /** A fast-forward push of a new commit. There is no force flag. */
  push(branch: string, sha: string): Promise<void>;
  /** Check-before-act for a comment: does a comment with this hidden marker exist? */
  hasComment(issueNumber: number, marker: string): Promise<boolean>;
  comment(issueNumber: number, body: string): Promise<void>;
  hasLabel(issueNumber: number, label: string): Promise<boolean>;
  addLabel(issueNumber: number, label: string): Promise<void>;
  /** Check-before-act for `openIssue`: an issue whose body carries this marker. */
  findIssueByMarker(marker: string): Promise<number | undefined>;
  openIssue(input: { title: string; body: string }): Promise<number>;
  /** Check-before-act for `postReview`: a review on this head SHA carrying the marker. */
  hasReview(prNumber: number, headSha: string, marker: string): Promise<boolean>;
  postReview(input: ReviewInput): Promise<void>;
  /** Check-before-act for findings: every `<!-- nightcrawler:finding:<id> -->` already in the PR's reviews. */
  reviewMarkers(prNumber: number): Promise<readonly string[]>;
  /** Check-before-act for the merge: is `sha` already an ancestor of `branch`? */
  isAncestor(sha: string, branch: string): Promise<boolean>;
  /** Merge a PR into night-integration only. Callers go through `courier.mergeIntoNightIntegration`. */
  mergeIntoNightIntegration(prNumber: number, headSha: string): Promise<void>;
}

/** The only review event that exists in this code: approve and request-changes can't be written. */
export const ReviewEventSchema = z.literal("COMMENT");
export type ReviewEvent = z.infer<typeof ReviewEventSchema>;

/** A PR review, checked at run time before it is sent (the type alone can be cast away). */
export const ReviewInputSchema = z.strictObject({
  prNumber: z.number().int().positive(),
  headSha: z.string().regex(/^[0-9a-f]{40}$/),
  event: ReviewEventSchema,
  body: z.string(),
  comments: z.array(z.strictObject({
    path: z.string().min(1),
    line: z.number().int().positive(),
    side: z.literal("RIGHT").optional(),
    body: z.string(),
  })),
});

export interface ReviewInput {
  readonly prNumber: number;
  readonly headSha: string;
  readonly event: ReviewEvent;
  readonly body: string;
  readonly comments: readonly { readonly path: string; readonly line: number; readonly side?: "RIGHT"; readonly body: string }[];
}

/** Hidden marker for idempotent comments: `<!-- nightcrawler:<caseId>:<action> -->`. */
export function marker(caseId: string, action: string): string {
  return `<!-- nightcrawler:${caseId}:${action} -->`;
}

export function caseBranch(caseId: string): string {
  return `nightcrawler/${caseId}`;
}

export const INTEGRATION_BRANCH = "night-integration";
/** A case target meaning "the repo's default branch, whatever it is called" (resolved when the case runs). */
export const DEFAULT_BRANCH_REF = "@default";

/** The first hidden marker in a text, or undefined. Parsed without a regex. */
export function findMarker(text: string): string | undefined {
  const start = text.indexOf("<!-- nightcrawler:");
  const end = start < 0 ? -1 : text.indexOf(" -->", start);
  return end < 0 ? undefined : text.slice(start, end + 4);
}
