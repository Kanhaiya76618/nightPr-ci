---
name: guard-layer
description: NightCrawler's guard layer - rules enforced in code on every tool call (Omega pre-action authorizers, capability grants, audit ledger), the diff re-check after Tirion, budgets and the allowed GitHub actions. Use when adding a tool, a GitHub action, a file operation, a budget, or anything an agent can call; and when writing guard tests.
---

# Guard layer: rules live in code

A rule that only lives in a prompt doesn't count. Every tool call passes two checks, and every
decision is written to the workspace's audit ledger.

## Structure (`src/guard/`)

```ts
import { composePreActionAuthorizers, createDefaultDenyPreActionAuthorizer,
  createSyscallTable, capabilitySet, FileOmegaAuditLogStore } from "@future-agi/omega-core";

// 1. Deny by default; only listed tools with passing rule checks are allowed.
const authorizer = composePreActionAuthorizers(
  createDefaultDenyPreActionAuthorizer(/* allow rules: see recipe 14 for the exact shape */),
  nightcrawlerRules, // our checks: paths, branches, diff cap, budgets, workspace scope
);

// 2. Capability grants per agent and workspace; every allow/deny in an HMAC-chained ledger.
const audit = new FileOmegaAuditLogStore(`state/audit/${ws}.ledger` /* + HMAC key from env */);
```

Check recipe 14 (`createDefaultDenyPreActionAuthorizer`) and recipe 19 (`createSyscallTable`,
`capabilitySet`) for exact option shapes before writing them, and record them in `docs/research.md`.

## The rules (each one has a test)

| Rule | Refuse when | On refusal |
|---|---|---|
| Existing tests are read-only | Modify/delete a file matching the repo's `tests.paths`, or test config (`pom.xml` surefire/failsafe sections, `jest.config.*`, `vitest.config.*`, `pytest.ini`, …) | Park case, "Needs you" |
| New tests allowed | Creating a new file under test paths is **allowed** | — |
| Forbidden paths | Read, write or send to a model: `.env`, `*.pem`, `*.key`, `**/secrets/**`, plus repo config | Park, audit entry |
| Diff cap | More than `guard.maxDiffLines` (200) changed lines | Park with a plan |
| Branch scope | Commit/push to anything but `nightcrawler/*` or `night-integration` | Refuse, audit |
| No force-push | Any non-fast-forward push | No code path exists |
| GitHub actions | Anything except `openDraftPR`, `updatePrBody` (our own case PR only), `openIssue`, `comment`, `addLabel`, `postReview`, `mergeIntoNightIntegration` and pushes to `nightcrawler/*` | No code path exists |
| Reviews are comments | `postReview` with any `event` but `"COMMENT"`; the parameter's type is the literal `"COMMENT"`, so this can't compile | No code path exists |
| Screen first | Any Docker, Tirion or Chromium call for a case whose Screen verdict is missing or `quarantine` | Refuse, audit |
| Tripwire paths | Tirion's diff touches `.github/workflows/**`, `mvnw`, `.mvn/wrapper/**`, `gradlew`, `gradle/wrapper/**`, git hooks, `.vscode/tasks.json`, Dockerfiles, adds a build plugin or repository, or adds lifecycle scripts; upgrade cases may change version numbers only | Park, audit |
| Proof tests | A Hunter proof-test diff that touches any non-test file, or edits an existing test | Refuse |
| Untrusted text | A model step for a case flagged for prompt injection is offered any write tool | Refuse |
| Merge precondition | `mergeIntoNightIntegration` without a passing Cloud PR gate **and** a promote decision from the promotion kernel | Refuse |
| Workspace scope | Any read/write of another workspace's repo, files, secrets or queue items | Refuse, audit, alert |
| Budgets | Case over 30 steps or $1.00; workspace night over $8.00 (Omega ledger + Tirion `usage.session`) | Stop case, report |
| Network | Build/test container with network; Tirion without `--allow-network=deny`; Witness Chromium on a network that isn't `--internal` | Refuse |
| Container secrets | Any secret in a build, test, app or browser container's environment or mounts | Refuse |
| Timeouts | External call without a timeout | Code review rule; lint if possible |

## After every Tirion run

Re-run the diff checks on `git diff --numstat <base>..HEAD` in the worktree, whatever Tirion reported:
changed-line count, touched paths against test paths and forbidden paths, and the branch name.

## Secrets

- Values never appear in prompts, checkpoints, journal entries, logs, reports or traces.
- The log writer scrubs known token shapes (GitHub `ghp_`, `github_pat_`, `gho_`, Sonar `squ_`,
  `sk-` model keys) and every value in the workspace's secret store.
- Tirion gets only its model key and a read-only `SONARQUBE_TOKEN` (for the SonarQube MCP Server) via
  `LocalSandbox.secretEnv`.
- Omega gotchas (`docs/research.md` §8):
  - Set `syscallPrincipal` whenever you pass a `syscallTable`. Without it no syscall check runs and the
    audit ledger stays empty.
  - `composePreActionAuthorizers()` with no arguments allows everything, so a test asserts our list is
    never empty.
  - An authorizer that throws aborts the whole run, so catch inside it and deny.
- The GitHub fine-grained token has Contents, Pull requests and Issues read/write and Metadata read, and
  **no Workflows permission**, so even a bug in our code can't change `.github/workflows/`.

## Writing a guard test

Arrange a fake tool call (path, branch, diff size, workspace), act through the composed authorizer, and
assert both the decision **and** the audit ledger entry. Use the TDD loop: test first, see it fail.
