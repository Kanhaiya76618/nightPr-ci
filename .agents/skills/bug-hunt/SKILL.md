---
name: bug-hunt
description: How NightCrawler's Historian learns from merged PRs into Omega memory and how the Hunter finds and proves bugs in open PRs and in the repo - GitHub endpoints, the Lesson and Finding schemas, the proof-first rule (a failing test or no claim), COMMENT-only reviews, finding fingerprints and markers. Use when writing src/memory, src/hunt, the pr_review or repo_bug stages, the Tirion proof-test prompt, or the "Learned from" and "Bugs found" output.
---

# Bug hunt: learn from merged PRs, prove every bug

Design: `docs/architecture.md` §16 (Historian) and §17 (Hunter). Omega memory names:
`docs/research.md` §7.1.

## Historian (night-level `learn` job per repo)

1. **Read** (read-only, ETags, token bucket), incremental from the last merged PR number in the journal:
   - `GET /repos/{o}/{r}/pulls?state=closed&sort=updated&direction=desc&per_page=50` → merged when `merged_at != null`
   - `GET /repos/{o}/{r}/pulls/{n}/files`, `/pulls/{n}/reviews`, `/pulls/{n}/comments`
   - `.github/pull_request_template.md`, `CONTRIBUTING.md`
2. **Screen** PR text with `screenBrowserContent`; skip and report flagged PRs.
3. **Extract, no model:** churn per file in bug-fix PRs, share of PRs that add tests, median size, commit style.
4. **Summarise** with an agent step, `tools: []`, structured output = `Lesson[]`; PR text passed as quoted data.
5. **Store** in Omega memory, one store per workspace and repo:

```ts
import { FileMemoryStore, createMemoryRecord, createProvenanceStampingMemoryStore,
  createExplainableMemoryStore, createTenantScopedMemoryStore, createMemoryWriteGate } from "@future-agi/omega-memory";

const base = new FileMemoryStore(`state/memory/${workspaceId}/${repo}.json`);   // (filePath, options?)
const scoped = createTenantScopedMemoryStore(base, { workspaceId });             // fail-closed view per workspace
const store = createExplainableMemoryStore(
  createProvenanceStampingMemoryStore(scoped, { source: "import", writerAgentId: "historian" }));
// source is an enum (runtime | learning | tool | conversation | user | import | …); PR URLs go in metadata

const record = createMemoryRecord({
  scope: "workspace", workspaceId, content: lesson.text, importance: lesson.confidence,
  tags: [lesson.kind, ...lesson.files],
  metadata: { sourcePrs: lesson.sourcePrs, status: "proposed", expiresAt: inDays(90) },
});
// screen with createMemoryWriteGate() first (recipe 22); scrub token shapes too: the gate only knows configured patterns
await store.put(record, { actor: { agentId: "historian" } });
```
Recall: `store.search({ text, scopes: ["workspace"], limit: 5 })` through the scoped view (it rechecks
every answer with the rule behind `filterMemoryRecordsForScopeIdentity`, recipe 25), and
`formatMemoryRecallExplanation` for the "why this lesson" line (recipe 29). Check the exact option
shapes in those recipes and record them in `docs/research.md`.

**Status:** `proposed` lessons are hints; `confirmed` (a member clicked confirm, recipe 33 promotion
queue) are rules. Never block on confirmation.

## Hunter

### Leads
- Sonar: bugs, vulnerabilities, hotspots (`sonarqube-gate` skill).
- Historian hotspots (files most touched by bug-fix PRs) and `bug_pattern` lessons → pattern siblings.
- For `pr_review`: the PR diff, Sonar's analysis of the PR, test results of the merge ref.

### The proof-first rule
A lead becomes `confirmed` only when **a new test file written by Tirion fails on the current code**
in the sandbox, for the predicted reason (match the assertion or exception named in the lead).
- Tirion task: "Write one new test file that fails if and only if this bug exists. Change nothing else."
- The guard refuses a proof diff that touches any non-test file or edits an existing test.
- Test passes, errors for another reason, or Tirion fails → `suspected`. Suspected findings never get a
  PR and appear only as a count plus details behind a link.
- For a `repo_bug`, the proof test is kept as the regression test: it must fail on the base and pass on
  the fix (Verify step 2).

### Fingerprints and markers
- Finding id: `sha1(ruleOrPattern + file + normalizedSnippet)` (strip whitespace, line numbers, literals).
- `pr_review` case id: from `pr:<n>:<headSha>`; `repo_bug` case id: the finding id.
- Review marker `<!-- nightcrawler:<caseId>:review -->`; per-finding marker
  `<!-- nightcrawler:finding:<findingId> -->`. Before posting, list existing review comments and drop
  findings whose marker is already there.

### Posting a review (Courier)
```ts
type ReviewEvent = "COMMENT";          // the only value that exists in our code
interface PostReview { pull: number; event: ReviewEvent; body: string;
  comments: { path: string; line: number; side: "RIGHT"; body: string }[] }
// POST /repos/{o}/{r}/pulls/{n}/reviews  (journaled activity + check-before-act on the markers)
```
Each confirmed comment: the claim in one sentence, the failing test output (trimmed), the Sonar rule if
any, a suggested fix, and the lessons it used ("learned from PR #41").

### Bug-report PR text (repo bugs)
What's wrong · where · how it was proved (failing output before, passing after) · Witness before/after
images if a web app · learned from (PR numbers + why) · improvement notes · gates passed + receipt link.

## Tests to write first
Finding fingerprint stable across line shifts; a second run on a new head SHA posts no duplicate
finding; `postReview` cannot be called with anything but `"COMMENT"` (type test + runtime Zod);
a proof diff touching `src/main/**` is refused; a passing proof test yields `suspected`; memory recall
for workspace A never returns workspace B's lessons; an expired lesson is not recalled.
