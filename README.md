# NightCrawler

An overnight CI crew of [Omega](https://github.com/future-agi/omega) agents. While you sleep it builds your
repos, reproduces failures, finds the commit that broke them, fixes what it safely can with **Tirion**,
proves each fix with tests and **SonarQube**, and leaves an honest morning report. It serves many
workspaces (teams) at once, fairly, and survives `kill -9` without repeating work.

Built for the Night Shift hackathon (WeMakeDevs; sponsors Sonar and Future AGI). Design: [`SPEC.md`](SPEC.md),
[`docs/architecture.md`](docs/architecture.md); verified tool facts: [`docs/research.md`](docs/research.md).

## Status: milestone M1 (foundations)

| Piece | Where | Omega construct |
|---|---|---|
| Supervisor: api, scheduler and N workers as child processes, restart with backoff, `state/host.lock`, stable worker ids, lease wait on start | `src/supervisor/` | — |
| Fair multi-tenant case queue at `state/queue.sqlite`, `tenantId` = workspace, `idempotencyKey` = case id, 15 s lease renewed every 5 s, per-workspace caps | `src/queue/` | `createWorkQueue`, `createWorkQueueSqliteEventStore` |
| Seven-stage case workflow with write-through checkpoints (`state/checkpoints/<ws>/<case>.json`) and resume | `src/workflow/` | `defineWorkflow`, `toolStep`, `agentStep`, `AgentWorkflowRunner` |
| Side effects as journaled activities at `state/journal.sqlite`, workspace in the tenancy, check-before-act | `src/stages/` | `runOmegaDurableTaskEpoch`, `planOmegaDurableTaskRecovery`, `SqliteOmegaDurableTaskJournalStore` |
| Case fingerprints (SPEC §7) | `src/store/fingerprint.ts` | — |
| Timestamped JSONL log `runs/<ws>/<night>.jsonl` with narration events (what, why, source) | `src/log/` | — |
| Keyless replay: recorded Detective and Tirion results in `replays/` | `src/replay/`, `replays/` | `scriptedModel` from `@future-agi/omega-core/testing` |

### M2 (real work)

| Piece | Where | Omega construct |
|---|---|---|
| Guard: default-deny authorizer on every model tool call, rules for forbidden paths, existing tests, diff cap, branch scope, tripwires, screen-first and untrusted text; every allow and deny in an HMAC-chained ledger per workspace (`state/audit/<ws>.ledger`) | `src/guard/` | `composePreActionAuthorizers`, `createDefaultDenyPreActionAuthorizer`, `FileOmegaAuditLogStore`, `authorizeOmegaOperation` |
| Sentinel (Screen): commit identity, imposter commits in the bare mirror, tripwires, exfiltration, gitleaks (redacted), OSV `querybatch`, prompt injection; `clear` / `caution` / `quarantine`, and a quarantined case goes straight to Deliver | `src/sentinel/`, `test/fixtures/sentinel/` | `screenBrowserContent`; workflow edge conditions |
| Reproducer: tests x3 in a no-network, no-secret container; flaky detection | `src/reproduce/` | `DockerSandbox` (`network: "none"`) |
| Detective: model step with one read-only tool behind the guard, typed Diagnosis, Night Bisect with one journaled activity per probe | `src/workflow/`, `src/investigate/` | `agentStep`, `runOmegaDurableTaskEpoch` |
| Fixer: Tirion headless (SPEC §6 flags) as a supervised worker; the ChangeSet comes from git and the guard re-checks it | `src/tools/tirion.ts`, `src/tools/changeset.ts` | `SubagentSupervisor`, `createShellSubagentProfile`, `FileSubagentSessionStore`, `LocalSandbox({ inheritEnv: false })` |

### M3 (proof and delivery)

| Piece | Where | Omega construct |
|---|---|---|
| Verifier: guard re-check, tests x3, the Sonar check (SonarQube MCP Server `analyze_code_snippet`, base vs fix), push, draft PR, SonarQube Cloud PR gate (head SHA matched first), eval, proof receipt, promotion decision; one retry with feedback, then park | `src/verify/`, `src/stages/verify-stage.ts` | `createOmegaEvidenceProofReceipt`, `createGroundTruthReceipt`, `decidePromotion`, `createPromotionLedger` |
| Courier: only the SPEC §8 GitHub actions (push, draft PR, comment, label, issue, COMMENT-only review, guarded merge into `night-integration`), each a journaled check-before-act activity | `src/courier/` | `runOmegaDurableTaskEpoch` |
| Historian: closed PRs with files and reviews (read-only, ETags), facts, lessons from a `tools: []` model step, stored per workspace and repo; top lessons go into Tirion's prompt and a "Learned from" list into PR text | `src/memory/` | `FileMemoryStore`, `createTenantScopedMemoryStore`, `createProvenanceStampingMemoryStore`, `createExplainableMemoryStore`, `createMemoryWriteGate` |
| Morning report from the night log, written once (`nightcrawler report <ws> [night]`) | `src/report/` | journaled activity |
| Read-only Fastify API over a SQLite read model (`state/nc.sqlite`), workspace from the token, SSE with `Last-Event-ID` | `src/api/`, `src/store/read-model.ts` | |
| UI v1: Dashboard, Stage View, Case page, Night Theatre text view, Glim in 2D (3D in M4b) | `ui/` | |

### M3.5 (live wiring)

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

The API reads tokens from `NC_API_TOKENS` (`token=ws1,ws2;token2=ws3`) and public workspaces from
`NC_PUBLIC_WORKSPACES`. Build the UI with `npm run build:ui`; the API serves `ui/dist`.

### M4 (bug hunt and Witness)

| Piece | Status | Where |
|---|---|---|
| Hunter leads: SonarQube bugs, vulnerabilities and hotspots, `bug_pattern` lessons (pattern siblings) and Historian hotspots; tests skipped, deduped by finding id, capped | works, tested | `src/hunt/leads.ts` |
| Proof-first: Tirion writes one new test per lead; the guard refuses any change to a non-test file, any edit to an existing test, or no new test; `confirmed` only when that test fails for the predicted reason, else `suspected`; the worktree is reset after each proof | works, tested with fakes | `src/hunt/prove.ts`, `src/guard/rules.ts` |
| Finding fingerprints `sha256(rule + file + normalized snippet)`, stable across line shifts, whitespace and literals; a confirmed finding becomes a `repo_bug` candidate whose case id is that fingerprint | works, tested | `src/hunt/finding.ts`, `src/hunt/repo-hunt.ts` |
| `pr_review` cases: the Hunter runs in Change (each proof a journaled activity); Deliver posts one review whose event is the literal `"COMMENT"` (type and Zod at run time), line comments for confirmed findings, suspected ones collapsed, a hidden marker per finding so a new push repeats none | works, tested | `src/stages/hunt-stage.ts`, `src/courier/actions.ts`, `src/hunt/review.ts` |
| Witness: an `--internal` Docker network with the app, a Playwright 1.65.1 server in `mcr.microsoft.com/playwright:v1.65.1-noble` and the journey runner; nothing published, all capabilities dropped; `page.screencast` (video + JPEG frames, ≤ 5 fps) before `context.tracing`, a screenshot and `trace.zip`; journeys on the base commit and the fix; each run a journaled activity (gate 3 in Verify) | works, tested with a fake Docker and a fake browser; **not yet run against real containers** | `src/witness/`, `witness/journeys/` |
| Host-wide `browserSlots` semaphore (SQLite, shared by every worker), fair per workspace by weight, leases expire if a holder dies | works, tested | `src/witness/slots.ts` |
| Frames as static files (`/api/ws/<ws>/cases/<id>/frames/...`, cached, workspace auth); SSE `frame` events carry only the URL | works, tested | `src/api/server.ts` |
| Theatre replay player: play, pause, 1×/2×/4×, scrubber; narration and frames synced by timestamp | works, logic tested | `ui/src/theatre/` |
| Nightly repo hunt: a due night queues one `repo_hunt` case per repo with a `hunt:` block, on the default branch; it runs Screen and tests ×3 like any case, the Hunter proves up to 5 leads, and Deliver queues each confirmed bug as a `repo_bug` case (deduped by fingerprint); suspected ones stay in the report | works; trigger and enqueue tested, the live case path is shared with `pr_review` | `src/schedule/live-tick.ts`, `src/stages/stages.ts`, `src/hunt/repo-hunt.ts` |

A repo's `witness:` block names the app image, command, built-app folder, port and the offline build command;
journeys are `witness/journeys/<repo>/<name>.ts` (a default export taking the page and `{ baseUrl }`).

### M4b (Glim, the guide)

| Piece | Status | Where |
|---|---|---|
| Glim in 3D with `three` 0.187.0 and `@react-three/fiber` 9.8.2 (pinned, checked: known maintainers, no install scripts, no OSV advisories): procedural head with visor, headlamp (red in quarantine) and moon notch; seven frosted-glass segments glowing with the seven stage statuses; moods as eye shapes only; about 4.5k triangles, no textures or model files | works, body plan tested; **not yet checked by eye in a browser** | `ui/src/guide/Glim3D.tsx`, `ui/src/guide/body.ts` |
| Cost: its own lazy chunk (the main bundle doesn't load three.js), pixel ratio capped at 1.5, `frameloop="demand"` with at most 30 fps while animating, nothing drawn while the tab is hidden | works, policy tested | `ui/src/guide/render-policy.ts` |
| 2D SVG fallback without WebGL, with `prefers-reduced-motion`, after a lost WebGL context, or with animation turned off (a button next to Glim, kept per browser) | works | `ui/src/guide/Glim.tsx`, `ui/src/guide/Glim2D.tsx` |
| Bubbles: narration events only, with their source link, mirrored in an `aria-live` region; segment meaning in text | works, tested | `ui/src/guide/guideState.ts`, `ui/src/guide/Glim.tsx` |
| First-visit tour: queue, pipeline, Night Theatre, morning report, Needs you; Next, Skip and Esc; seen state kept per browser | works, logic tested; the report stop has no page to highlight yet, so it shows its card only | `ui/src/guide/tour.ts`, `ui/src/guide/GuideTour.tsx` |

## Requirements

Node 22.18 or newer. No API keys and no Docker for M1.

## Run it

```bash
npm ci
npm run build
node dist/index.js start                                   # supervisor; Ctrl-C or `stop` ends it
node dist/index.js run-now petclinic-team petclinic-night  # in another terminal: queue the recorded case
node dist/index.js stop                                    # finish the current step and exit
node dist/index.js doctor                                  # live mode: can each adapter be reached?
node dist/index.js start --live                            # needs the secrets nightcrawler.yml names
```

Configuration is [`nightcrawler.yml`](nightcrawler.yml), validated with Zod at start-up. Secrets are named
there by environment variable only; see [`.env.example`](.env.example).

## Pull the plug (one command)

```bash
npm run plug-test
```

It starts the crew, sends a real `SIGKILL` to the whole process group while Verify is inside its
"open draft PR" call, restarts, waits for the case to finish and counts side effects. Expected ending:

```text
Resumed case 3523ccf763b4 at Verify (stage 6 of 7). Skipped 5 finished stages and 22 finished steps.
side effects: push 1, pr 1, comment 1, label 1, merge 1
duplicates: 0
```

Details for judges: [`docs/pull-the-plug.md`](docs/pull-the-plug.md).

## Develop

```bash
npm test           # vitest: fingerprints, resume after a crash, per-workspace fairness
npm run lint       # eslint
npm run typecheck
```

## Honesty notes

- The recorded case in `replays/petclinic-team/petclinic-night/` is illustrative, written for M1's replay
  mode; it is not output from a real night. Replay mode writes GitHub effects to
  `state/replay-github/<ws>/effects.jsonl`, never to GitHub.
- The kill in `plug-test` is a real `SIGKILL`; the queue, checkpoints and journal are the real Omega ones.

## Tools used

- **Tirion** (Sonar): the main coding tool, and the crew's Fixer from M2.
- **Omega** (Future AGI): `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`.
- **SonarQube Cloud**: quality gate on this repo.
- Other tools used: **Claude Code** (planning, docs, reviews).

## Seeded breaks

Every break we put into the target fork on purpose is a real commit, listed here. Nothing else in the demo is staged.

| Target | Branch | Commit | What it breaks |
|---|---|---|---|
| [Kanhaiya76618/spring-petclinic-night](https://github.com/Kanhaiya76618/spring-petclinic-night) | `night-integration` | [`a4a22c5`](https://github.com/Kanhaiya76618/spring-petclinic-night/commit/a4a22c5) | `Owner.getPet(name)` matches case-sensitively after lowercasing the name, so pets like "Max" are no longer found (OwnerControllerTests) |

## License

Apache-2.0, see [`LICENSE`](LICENSE).
