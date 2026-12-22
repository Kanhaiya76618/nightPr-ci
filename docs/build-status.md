# Build status, piece by piece

What each part does, where it lives and which Omega construct it uses. Overview: [`README.md`](../README.md).

## M1 (foundations)

| Piece | Where | Omega construct |
|---|---|---|
| Supervisor: api, scheduler and N workers as child processes, restart with backoff, `state/host.lock`, stable worker ids, lease wait on start | `src/supervisor/` | — |
| Fair multi-tenant case queue at `state/queue.sqlite`, `tenantId` = workspace, `idempotencyKey` = case id, 15 s lease renewed every 5 s, per-workspace caps | `src/queue/` | `createWorkQueue`, `createWorkQueueSqliteEventStore` |
| Seven-stage case workflow with write-through checkpoints (`state/checkpoints/<ws>/<case>.json`) and resume | `src/workflow/` | `defineWorkflow`, `toolStep`, `agentStep`, `AgentWorkflowRunner` |
| Side effects as journaled activities at `state/journal.sqlite`, workspace in the tenancy, check-before-act | `src/stages/` | `runOmegaDurableTaskEpoch`, `planOmegaDurableTaskRecovery`, `SqliteOmegaDurableTaskJournalStore` |
| Case fingerprints (SPEC §7) | `src/store/fingerprint.ts` | — |
| Timestamped JSONL log `runs/<ws>/<night>.jsonl` with narration events (what, why, source) | `src/log/` | — |
| Keyless replay: recorded Detective and Tirion results in `replays/` | `src/replay/`, `replays/` | `scriptedModel` from `@future-agi/omega-core/testing` |

## M2 (real work)

| Piece | Where | Omega construct |
|---|---|---|
| Guard: default-deny authorizer on every model tool call, rules for forbidden paths, existing tests, diff cap, branch scope, tripwires, screen-first and untrusted text; every allow and deny in an HMAC-chained ledger per workspace (`state/audit/<ws>.ledger`) | `src/guard/` | `composePreActionAuthorizers`, `createDefaultDenyPreActionAuthorizer`, `FileOmegaAuditLogStore`, `authorizeOmegaOperation` |
| Sentinel (Screen): commit identity, imposter commits in the bare mirror, tripwires, exfiltration, gitleaks (redacted), OSV `querybatch`, prompt injection; `clear` / `caution` / `quarantine`, and a quarantined case goes straight to Deliver | `src/sentinel/`, `test/fixtures/sentinel/` | `screenBrowserContent`; workflow edge conditions |
| Reproducer: tests x3 in a no-network, no-secret container; flaky detection | `src/reproduce/` | `DockerSandbox` (`network: "none"`) |
| Detective: model step with one read-only tool behind the guard, typed Diagnosis, Night Bisect with one journaled activity per probe | `src/workflow/`, `src/investigate/` | `agentStep`, `runOmegaDurableTaskEpoch` |
| Fixer: Tirion headless (SPEC §6 flags) as a supervised worker; the ChangeSet comes from git and the guard re-checks it | `src/tools/tirion.ts`, `src/tools/changeset.ts` | `SubagentSupervisor`, `createShellSubagentProfile`, `FileSubagentSessionStore`, `LocalSandbox({ inheritEnv: false })` |

## M3 (proof and delivery)

| Piece | Where | Omega construct |
|---|---|---|
| Verifier: guard re-check, tests x3, the Sonar check (SonarQube MCP Server `analyze_code_snippet`, base vs fix), push, draft PR, SonarQube Cloud PR gate (head SHA matched first), eval, proof receipt, promotion decision; one retry with feedback, then park | `src/verify/`, `src/stages/verify-stage.ts` | `createOmegaEvidenceProofReceipt`, `createGroundTruthReceipt`, `decidePromotion`, `createPromotionLedger` |
| Courier: only the SPEC §8 GitHub actions (push, draft PR, comment, label, issue, COMMENT-only review, guarded merge into `night-integration`), each a journaled check-before-act activity | `src/courier/` | `runOmegaDurableTaskEpoch` |
| Historian: closed PRs with files and reviews (read-only, ETags), facts, lessons from a `tools: []` model step, stored per workspace and repo; top lessons go into Tirion's prompt and a "Learned from" list into PR text | `src/memory/` | `FileMemoryStore`, `createTenantScopedMemoryStore`, `createProvenanceStampingMemoryStore`, `createExplainableMemoryStore`, `createMemoryWriteGate` |
| Morning report from the night log, written once (`nightcrawler report <ws> [night]`) | `src/report/` | journaled activity |
| Read-only Fastify API over a SQLite read model (`state/nc.sqlite`), workspace from the token, SSE with `Last-Event-ID` | `src/api/`, `src/store/read-model.ts` | |
| UI v1: Dashboard, Stage View, Case page, Night Theatre text view, Glim in 2D | `ui/` | |

## M3.5 (live wiring)

| Piece | Status | Where |
|---|---|---|
| Live GitHub client over REST with `fetch`: refuses any branch or base outside `nightcrawler/*` and `night-integration` and the target's default branch before a write, COMMENT-only reviews, retries 5xx and rate limits with backoff, re-checks a write that failed after it landed, ETags on GETs, token only in the header | works, tested against a recorded HTTP fake | `src/tools/github-live.ts` |
| Case sources: red CI on `night-integration` (GitHub Actions, else commit statuses), open PRs to review, open SonarQube issues outside tests; dedup by fingerprint; at most 50 new cases per workspace a night | works, tested | `src/schedule/sources.ts` |
| Nightly schedule in each workspace's time zone (DST-aware), once per night across restarts, round-robin across workspaces | works, tested | `src/schedule/nightly.ts`, `src/schedule/live-tick.ts` |
| Secrets from the environment or `.env` (own parser), fail fast naming the variable, classic tokens refused, values scrubbed from the night log | works, tested | `src/config/secrets.ts`, `src/live/startup.ts` |
| `start --live`: secrets checked at start, scheduler polls and runs the schedule | works | `src/index.ts`, `src/schedule/scheduler.ts` |
| `doctor`: Docker, tirion, git, gitleaks, tirion with the Fixer's environment (`tirion headless`), secrets, OSV, GitHub token (reads the target, its Actions and Commit statuses; no admin, no workflow scope), SonarQube token | works, tested | `src/live/doctor.ts` |
| Live cases through the same workflow, checkpoints and journal as replay: Screen on a bare git mirror (branches and tags only) with author logins, signature checks and PR text from GitHub, gitleaks, OSV and registry publish times; the Docker reproducer (network none); the Detective on the workspace's model; Tirion headless (SPEC §6 flags) in a detached case worktree; the ChangeSet from git; the SonarQube MCP Server and the SonarQube Cloud PR gate; push and PRs through the live GitHub client | works, tested end to end with a fake for each adapter and real git (including a crash mid-Verify that resumes with no duplicate) | `src/live/` |
| Parking in Needs you only for real blocks: a missing secret or setting, an adapter `doctor` reports down, or a Screen quarantine | works, tested | `src/live/live-case.ts` |
| Night Bisect for live cases | **not yet**: there is no known green commit, so Investigate skips bisect | |

Live settings: each workspace needs `models.detective` (an Omega `vendor:model` string; its key is
`secrets.modelKey`) and each repo needs `sandbox` and `commands`. Optional environment variables:
`NC_SONAR_MCP_IMAGE` (a pinned `sonarsource/sonarqube-mcp:<tag>`; without it the Sonar check is `skipped`,
and with `sonar.gate: required` every fix then waits in Needs you), `NC_TIRION_SETTINGS_PATH` and `NC_TIRION_MCP_CONFIG` (Tirion's worker settings
and MCP file). A red check on `night-integration` arrives as an `unknown` case, which is report-only.

Recorded cases always replay, also under `--live`: replay mode answers each port from `replays/` and never
calls Docker, Tirion, git or the network.

People sign in with an email code (`src/auth/`): `NC_LOGIN_EMAILS` (`a@x.com=ws1,ws2;b@y.com=ws3`) says who and for
which workspaces; `NC_RESEND_API_KEY` and `NC_MAIL_FROM` mail the codes, else they are printed in the crew's terminal.
The API also reads tokens from `NC_API_TOKENS` (`token=ws1,ws2;token2=ws3`) and public workspaces from
`NC_PUBLIC_WORKSPACES`. Build the UI with `npm run build:ui`; the API serves `ui/dist`.

## M4 (bug hunt and Witness)

| Piece | Status | Where |
|---|---|---|
| Hunter leads: SonarQube bugs, vulnerabilities and hotspots, `bug_pattern` lessons (pattern siblings) and Historian hotspots; tests skipped, deduped by finding id, capped | works, tested | `src/hunt/leads.ts` |
| Proof-first: Tirion writes one new test per lead; the guard refuses any change to a non-test file, any edit to an existing test, or no new test; `confirmed` only when that test fails for the predicted reason, else `suspected`; the worktree is reset after each proof | works, tested with fakes | `src/hunt/prove.ts`, `src/guard/rules.ts` |
| Finding fingerprints `sha256(rule + file + normalized snippet)`, stable across line shifts, whitespace and literals; a confirmed finding becomes a `repo_bug` candidate whose case id is that fingerprint | works, tested | `src/hunt/finding.ts`, `src/hunt/repo-hunt.ts` |
| `pr_review` cases: the Hunter runs in Change (each proof a journaled activity); Deliver posts one review whose event is the literal `"COMMENT"` (type and Zod at run time), line comments for confirmed findings, suspected ones collapsed, a hidden marker per finding so a new push repeats none | works, tested | `src/stages/hunt-stage.ts`, `src/courier/actions.ts`, `src/hunt/review.ts` |
| Witness: an `--internal` Docker network with the app, a Playwright 1.65.1 server in `mcr.microsoft.com/playwright:v1.65.1-noble` and the journey runner; nothing published, all capabilities dropped; `page.screencast` (video + JPEG frames, ≤ 5 fps) before `context.tracing`, a screenshot and `trace.zip`; journeys on the base commit and the fix; each run a journaled activity (gate 3 in Verify) | works; run live against real containers on 2026-12-22 (PRs 1 to 4 on the target) | `src/witness/`, `witness/journeys/` |
| Host-wide `browserSlots` semaphore (SQLite, shared by every worker), fair per workspace by weight, leases expire if a holder dies | works, tested | `src/witness/slots.ts` |
| Frames as static files (`/api/ws/<ws>/cases/<id>/frames/...`, cached, workspace auth); SSE `frame` events carry only the URL | works, tested | `src/api/server.ts` |
| Theatre replay player: play, pause, 1×/2×/4×, scrubber; narration and frames synced by timestamp | works, logic tested | `ui/src/theatre/` |
| Nightly repo hunt: a due night queues one `repo_hunt` case per repo with a `hunt:` block, on the default branch; it runs Screen and tests ×3 like any case, the Hunter proves up to 5 leads, and Deliver queues each confirmed bug as a `repo_bug` case (deduped by fingerprint); suspected ones stay in the report | works; trigger and enqueue tested, the live case path is shared with `pr_review` | `src/schedule/live-tick.ts`, `src/stages/stages.ts`, `src/hunt/repo-hunt.ts` |

A repo's `witness:` block names the app image, command, built-app folder, port and the offline build command;
journeys are `witness/journeys/<repo>/<name>.ts` (a default export taking the page and `{ baseUrl }`).

## Glim, the guide

A 2D blocky character at a night desk who walks along the stages and reads out the crew's own narration, with a
first-visit tour. Code: `ui/src/guide/`. An earlier 3D version was replaced.
