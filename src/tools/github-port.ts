/**
 * The GitHub actions the crew may take (SPEC §8), each paired with the read it needs for check-before-act.
 * Merge to main, approve, request-changes, force-push and branch deletion have no method here, on purpose.
 */
export interface GithubPort {
  /** Check-before-act for `openDraftPR`: an open PR whose head is this branch. */
  findOpenPrByHead(head: string): Promise<number | undefined>;
  openDraftPR(input: { head: string; base: string; title: string; body: string }): Promise<number>;
  /** Check-before-act for a push: the remote branch's head SHA. */
  remoteBranchSha(branch: string): Promise<string | undefined>;
  /** A fast-forward push of a new commit. There is no force flag. */
  push(branch: string, sha: string): Promise<void>;
  /** Check-before-act for a comment: does a comment with this hidden marker exist? */
  hasComment(issueNumber: number, marker: string): Promise<boolean>;
  comment(issueNumber: number, body: string): Promise<void>;
  hasLabel(issueNumber: number, label: string): Promise<boolean>;
  addLabel(issueNumber: number, label: string): Promise<void>;
}

/** Hidden marker for idempotent comments: `<!-- nightcrawler:<caseId>:<action> -->`. */
export function marker(caseId: string, action: string): string {
  return `<!-- nightcrawler:${caseId}:${action} -->`;
}

export function caseBranch(caseId: string): string {
  return `nightcrawler/${caseId}`;
}
