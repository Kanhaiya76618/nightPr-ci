# NightCrawler: project spec (v3.1)

> An overnight CI crew. While you sleep it builds your repos, catches compile errors, failing tests,
> flaky tests and broken dependency upgrades, finds the commit that broke things, fixes what it safely
> can with Tirion, proves every fix with tests and SonarQube, and leaves you an honest morning report.
> It also hunts bugs in open PRs and in the repo (proving each with a failing test), learns from the
> PRs your team already merged, refuses to run look-alike or tampered commits and dependencies, and
> shows its work live in a real Chromium browser.
> It serves many teams at once, fairly, without one team's night slowing another's.

- **Hackathon:** Night Shift by WeMakeDevs (sponsors: Sonar and Future AGI)
- **Crew repo:** `github.com/Kanhaiya76618/nightPr-ci` (public). Product name: NightCrawler.
- **Deadline:** Wed, Dec 23, 2026, 11:59 PM IST (aim to submit by 6 PM)
- **Read with:** [`docs/architecture.md`](docs/architecture.md) (the design) and
  [`docs/research.md`](docs/research.md) (verified facts about Omega, Tirion, SonarQube, Future AGI and
  the rules). Every coding session (Tirion or Claude Code) reads `AGENTS.md` and this file first.

### What changed in v3.1 (2026-12-19, after checking the research report)

Findings and sources: [`docs/research.md`](docs/research.md) §8.

1. **Sonar Vortex is paid-only** (an add-on to the Enterprise or annual Team plan), so Gate 4 is now
   the **Sonar check**: the SonarQube MCP Server's local analysis of every changed file. Tirion gets the
   server with read-only tools to check its own work, and the Verifier runs the check itself. Vortex is
   used only when an organization has it. If the MCP server is down, Gate 4 shows "skipped" in grey and
   the SonarQube Cloud PR gate (Gate 5) still decides.
2. **SonarQube Cloud: organization `kanhaiya76618` on the Free plan** (it now covers unlimited public
   lines of code; there is no separate OSS plan to pick). Projects: `Kanhaiya76618_nightPr-ci` and
   `Kanhaiya76618_spring-petclinic-night`. Whether Free analyses PRs on public repos is checked on the
   first draft PR. The target fork scans with the Maven plugin
   (`sonar-maven-plugin:sonar`).
3. **Skills live in `.agents/skills/`**, where Tirion looks. `.claude/skills` is a link to it for
   Claude Code.
4. **No `--output-schema`.** Tirion refuses it with local models, so the ChangeSet comes from `git diff`
   in the worktree.
5. **One Playwright version: 1.65.1**, the exact version Omega's browser package depends on, with the
   image `mcr.microsoft.com/playwright:v1.65.1-noble`. Witness journeys use plain Playwright; Omega's
   governed browser agent is optional.
6. **Pull-the-plug without API keys:** `npx nightcrawler plug-test --replay` uses recorded model and
   Tirion results, because judges run the test themselves. Never cut.
7. **Faster resume:** a 15 s lease window with 5 s heartbeats. Omega's queue keeps a dead worker's case
   until its lease window ends (30 s by default).
8. **Target chosen:** petclinic at `a50bfb6` (Spring Boot 3.3.5, November 2024, Java 17). Patch and minor
   upgrades are night work; Spring Boot 4 is the major upgrade, parked with a migration plan.
9. **Glim, the guide:** a 3D glow-worm in the corner of every page. Its seven glowing segments are the
   case's seven stages, and it says only what the crew logged, with a link to the source
   (`docs/architecture.md` §20, skill `guide-character`).
10. **The 6-hour run** needs the Mac awake with the lid **open** (`caffeinate -dims`), or a small Linux
    VM. A closed MacBook lid puts the machine to sleep even with `caffeinate`.

### What changed in v3 (2026-12-19)

1. **Four new agents (ten in all):** **Sentinel** (supply-chain and trojan defence), **Historian**
   (learns from merged PRs into Omega memory), **Hunter** (bug hunting in PRs and in the repo) and
   **Witness** (runs the app in Chromium, before and after a fix). Design: `docs/architecture.md` §16–19.
2. **A new stage, Screen, before Reproduce.** Seven stages now: nothing from a repo runs until
   Sentinel clears it. Quarantined commits never run.
3. **Proof-first bug hunting.** A bug is reported as confirmed only when a new test that Tirion writes
   fails on the current code. No PR without that test.
4. **PR reviews**, comments only: the review's `event` is typed as the literal `"COMMENT"`.
5. **Night Theatre:** every step is narrated with its source (log line, PR, Sonar rule, lesson); a
   live view shows Chromium frames, Tirion's diff or test output; finished cases replay in a player.
6. **Threat model:** [`docs/threat-model.md`](docs/threat-model.md), with real incidents (tj-actions,
   Shai-Hulud, s1ngularity, imposter commits) and a test for each mitigation.
7. **Questions for you:** agents record questions with the default they took and carry on; answers
   feed the next night.

### What changed from v1 after research (2026-12-18)

1. **Omega names are verified** against the source. `FileDurableRunStore`, `DurableRunWorker`, `defineCrew`
   exist. We also use `defineWorkflow` + `AgentWorkflowRunner` (stage checkpoints),
   `runOmegaDurableTaskEpoch` (journaled side effects), `createWorkQueue` (multi-tenant fair queue),
   `SubagentSupervisor` (Tirion), pre-action authorizers, the audit ledger, the spend ledger and proof
   receipts. Imports come from `@future-agi/omega-core`. `@omega/*` names are workspace-only and
   must never be installed.
2. ~~Tirion has SonarQube built into its loop ("Vortex").~~ Superseded in v3.1: Vortex is a paid
   add-on, so Gate 4 uses the SonarQube MCP Server.
3. **Future AGI tracing is native in Omega** (`FI_API_KEY` + `FI_SECRET_KEY`), so traceAI is optional.
   Evals use `@future-agi/agent-learning-kit` (the successor of `ai-evaluation`).
4. **Tirion reads `AGENTS.md`** (and falls back to `CLAUDE.md`), so project rules live in `AGENTS.md`.
5. **Rules we had missed:** the repo needs an open-source license; the event's SonarQube gate can't be
   changed or weakened; the 6-hour run must be 6 hours *in a row*; faked logs or staged demos
   disqualify you.
6. **Multi-user:** workspaces (tenants), weighted fair queue, per-workspace caps, isolation and an API
   that never does heavy work. See §4.2.
7. **Verify opens a draft PR** (SonarQube Cloud needs a PR to gate), and Deliver promotes it.

---

## 0. Rules for whoever writes code in this repo

1. **Tirion is the main coding tool.** The hackathon requires it, and the demo video must show Tirion
   building the project. Claude Code helps with planning, docs and reviews; list it in the README under
   "Other tools used".
2. **Agents run on Omega.** Install `@future-agi/omega-core`, `@future-agi/omega-sdk`,
   `@future-agi/omega-memory` (and the CLI `@future-agi/omega`). Never install anything from the `@omega`
   npm scope. Import from `@future-agi/omega-core` even when a cookbook file says `@omega/core`.
3. **Keep the SonarQube quality gate green on `main`** without touching the gate, exclusions or coverage
   settings to get there. Fix Sonar issues as they appear and don't squash history: judges want to see
   issues found and fixed.
4. **Commit small and often**, conventional commits. When fixing a Sonar issue, put the rule key in the
   message, e.g. `fix(typescript:S1192): extract repeated log label`.
5. **Check Omega names against `docs/research.md` §2** before using them. If a name isn't there, look it
   up in the Omega repo (cookbook recipe + `packages/core/src`) and add it to `research.md`.
6. Never commit secrets. `.env` is git-ignored; ship `.env.example`.
7. Every record, file path, queue item, journal key and log line carries a `workspaceId`.

---

## 1. Hackathon requirements (hard, non-negotiable)

| Requirement | How NightCrawler meets it |
|---|---|
| Built with Tirion | Tirion writes the source; README and demo show it |
| Public repo with an open-source license, README, no secrets | `LICENSE` (Apache-2.0), `.gitignore`, secret scan in CI |
| SonarQube Cloud connected, the event's gate passing on `main` (not weakened) | Two Sonar projects: the crew repo and the target fork |
| Agents run on Omega | Every agent is an Omega construct (§6); every stage is a checkpointed workflow step |
| 6+ hours in a row, untouched, with a timestamped log | Nightly schedule; `runs/<ws>/<date>.jsonl` committed |
| Pull-the-plug: stop mid-job, restart, continue without redoing finished work | Checkpoints + journaled activities + check-before-act; `npm run plug-test` |
| Demo video ≤ 3 min: Tirion building, agents working, pull-the-plug | Script in §14 |
| Feedback form on Tirion and Omega | Keep `docs/feedback-notes.md` as we go |
| Code, agents and Sonar projects created during Dec 17–23 | Fresh repo and fresh Sonar projects |
| No faked logs or staged demos | Real `kill -9`; any breaks seeded into the target fork are real commits, listed in the README |

**FAQ rules that matter**
- Answering an agent during the 6-hour run counts as touching it. **Agents never block.** Anything that
  needs a person goes into the morning report's "Needs you" list.
- The target must be a repo you're allowed to use (your own, or an open-source fork). No employer code.
- Judges run the pull-the-plug test themselves for top finalists: it must work from the README in one command.
- Solo or up to 4 people. Every member registers.

### Scorecard (100 points)

| Points | Criterion | Judged by | Our angle |
|---|---|---|---|
| 25 | Use of Tirion and SonarQube | Sonar | Tirion builds the project, is the Fixer and writes every proof test; Sonar check in Tirion's loop (SonarQube MCP Server); Cloud PR gate; Sonar issues and hotspots drive the Hunter; visible Sonar fixes in history |
| 25 | Use of Omega | Future AGI | Ten agents on real Omega constructs; checkpoints + journals; fair multi-tenant queue; memory with provenance and expiry; recorded browser sessions; no repeated work; long readable log; traces in Future AGI |
| 20 | How the two work together | Sonar + Future AGI | Best tier: every change through Tirion; nothing pushed until the Sonar check is clean; nothing merges until the Cloud gate passes and an Omega proof receipt says promote; Sonar finds, Hunter proves, Tirion fixes, Sonar re-checks |
| 20 | Would a real team leave it running? | WeMakeDevs | Sentinel screens before anything runs; proof-first bug reports; reviews are comments only; guards in code with tests; no merge-to-main code path; budgets; multi-tenant isolation; honest report; humans merge |
| 10 | Demo video | WeMakeDevs | Each scene labelled with the criterion it proves; live Chromium before/after |

Tie-break: the "work together" score. Bonuses: best morning report (AirPods per member), best social
post (X + LinkedIn, tag @SonarSource, @FutureAGI_, @WeMakeDevs), Apple HomeView draw (star Omega).

---

## 2. What we learned and how it shapes the design

### From past WeMakeDevs winners
- **Real ops problems win.** CI breakage at night is one.
- **Prove one thing with evidence.** Every fix ships a proof receipt.
- **Break it live.** A real kill button and a one-command plug test.
- **Honesty wins.** The report leads with failures.
- **Named roles with a quality gate.** Ten agents; SonarQube is the gate.

### From the prOwl demo video
- **Reproduce before touching anything**, in Docker with no network.
- **Guardrails live in code, not prompts.** Every tool call is checked (Omega authorizers + our rules).
- **Dangerous GitHub actions don't exist.** Merge-to-main, approve, force-push and branch deletion have no code path.
- **Run timeline UI** (Trigger → Screen → Reproduce → Investigate → Change → Verify → Deliver) with statuses and a "Why" per stage.
- **Every run shows type, repo, start, duration, steps, cost, model.**
- **Recorded replay** of a case without calling a model.
- Difference: prOwl has no framework. **We use Omega** for durability, the queue, authorizers, budgets, receipts and tracing.

### From Jenkins
Stage View grid, Pipeline Graph View with live logs, run sidebar (Status, Changes, Console Output,
Pipeline Overview, Restart from Stage, Replay), durable pipelines, build history with weather icons,
test trends, Changes/culprits, fingerprints, and pipeline-as-a-file (`nightcrawler.yml`).

### What NightCrawler does that Jenkins doesn't
1. **Night Bisect**: finds the exact breaking commit overnight; each probe is a journaled step, so a crash mid-bisect resumes at the right probe.
2. **Explained console**: every failure gets a plain-English "Why" linked to the log lines that prove it.
3. **Failure fingerprints across nights**: "seen 3 nights in a row", "same as case #12".
4. **Fix with proof**: Tirion fixes; guard, tests ×3, the Sonar check, the SonarQube Cloud PR gate and a Future AGI eval must all pass, and an Omega proof receipt records it.
5. **Auto-resume without babysitting**, with no duplicate PRs or comments.
6. **Many teams, one crew**: fair sharing and isolation between workspaces.
7. **Morning report** instead of a wall of red emails.
8. **Bug hunt with proof**: Hunter finds bugs in PRs and in the repo, and Tirion proves each one with a failing test before anyone hears about it.
9. **Learns the team's ways**: Historian reads merged PRs and their reviews, so fixes and PR text look like what maintainers already accept, with a "Learned from" list on every PR.
10. **Sentinel**: look-alike authors, imposter commits, tampered workflows, malicious dependencies and added secrets are quarantined before anything runs.
11. **Night Theatre**: watch the crew work live (narrated steps with sources, Chromium frames, Tirion's diff), or replay any case later.

---

## 3. What NightCrawler handles (the night chores)

| Chore | Trigger | What the crew does | Output |
|---|---|---|---|
| **Compile errors** | Build stage fails | Parse errors into `file:line:message`, reproduce, bisect if it used to compile, Tirion fixes | Draft PR or issue |
| **Failing tests (bugs)** | Tests fail all 3 runs | Reproduce, bisect to the culprit, Tirion fixes the code (never the existing test), may add a regression test | Draft PR naming the culprit commit |
| **Flaky tests** | Tests fail in some runs and pass in others | Record flake rate per test across nights; never auto-skip | "Needs you" entry with flake history; optional quarantine PR marked for review |
| **New version issues** | Dependency upgrade stage | Bump one dependency at a time (patch, then minor); if build/tests break, Tirion adapts the code within the size cap; majors are report-only | Draft PR per upgrade, or a parked migration plan |
| **Improvements** | Build fully green | Pull safe SonarQube issues and fix them | Draft PRs that close Sonar issues |
| **PR bug hunt** | PR opened or updated | Screen, build + tests ×3 on the PR, read Sonar's PR analysis and recalled lessons, prove each suspected bug with a new failing test | One review with `COMMENT` only: confirmed findings with proof; suspected ones collapsed |
| **Repo bug hunt** | Default branch green, budget left | Leads from Sonar bugs/hotspots, Historian hotspots and past bug patterns; prove with a failing test; Tirion fixes | Draft PR with a bug report (proof before/after, learned-from PRs); "suspected, not proven" list in the report |
| **Supply-chain watch** | Every new commit, PR head and dependency change | Sentinel: signatures and identity, imposter commits, tripwire paths, exfiltration patterns, secrets, OSV malicious/vulnerable packages | Quarantine + "🛡️ Security" in the report, a label and one comment; or "clear" |
| **Learn the repo** | Nightly, incremental | Historian reads merged and rejected PRs with reviews; lessons with sources into Omega memory | Lessons used by Fixer, Hunter, Courier and the eval; proposed lessons to confirm in the UI |

---

## 4. Architecture

Full design with diagrams: [`docs/architecture.md`](docs/architecture.md). Summary:

- `nightcrawler start` runs a **supervisor** that starts an **api** (Fastify + SSE), a **scheduler**
  (Watchman + read-model projector) and **N workers**, and restarts any that die.
- Workers lease cases from **Omega's work queue** (SQLite), run each case as an **Omega workflow**
  (seven stages, checkpointed), and do every side effect as a **journaled Omega activity**.
- **Sentinel** screens before anything runs (stage 2). **Historian** keeps lessons from merged PRs in
  **Omega memory**. **Hunter** proves bugs with failing tests. **Witness** drives Chromium through
  Omega's governed, recorded browser sessions.
- The **Fixer** runs **Tirion headless** under Omega's **`SubagentSupervisor`** in a git worktree.
- **Verify** gates on the guard, tests ×3, Witness (web apps), the Sonar check, the SonarQube Cloud PR
  gate and a Future AGI eval, then asks Omega's promotion kernel.
- Omega traces go to **Future AGI** natively.

### 4.1 Two repos, two SonarQube projects
1. **`nightPr-ci`**: the crew (TypeScript, Node 22.18+). Sonar gate must pass on `main`.
2. **Target repo** (created 2026-12-19): **`Kanhaiya76618/spring-petclinic-night`**, public. It holds
   `spring-projects/spring-petclinic` history up to `a50bfb6` (Spring Boot 3.3.5, Nov 2024; Apache-2.0,
   licence kept). `main` and `night-integration` both start there. It's a plain repo, **not a GitHub
   fork**: in a fork, PRs default to the upstream project, and resetting a fork's `main` would need a
   force-push. ("Target fork" elsewhere in the docs means this repo.) Story: "NightCrawler brings a
   two-year-old app up to date while you sleep." It needs a GitHub Actions workflow that builds, tests and
   scans with the Sonar Maven plugin on PRs (with `fetch-depth: 0`; see the `sonarqube-gate` skill).
   Its own `maven-build.yml` and `gradle-build.yml` run only on `main`, so they don't fire on our PRs. Pick another target only if it has a test suite, real dependencies, SonarQube
   issues and a build under ~5 minutes.
3. **Second workspace for the demo**: the crew watches its **own repo** too, as a separate workspace.
   That shows multi-tenancy live and means the crew helps keep its own Sonar gate green (humans merge).

### 4.2 Multi-user (several people and teams at once)
- **Workspace = tenant.** Members have roles `owner`, `operator` and `viewer`. Every row, file, queue
  item, journal key, audit ledger, trace project and log carries `workspaceId`.
- **Fairness:** Omega's weighted fair queue (priority, then fewest leases per weight, then oldest) plus a
  per-workspace concurrency cap (default 2) enforced with `lease(workerId, { tenantId })`.
- **Isolation:** per-workspace worktrees, caches, checkpoints, logs, budgets, audit ledgers, encrypted
  secrets and Future AGI trace projects. One Docker container per run with CPU, memory and PID limits.
- **No lag:** the API only reads an indexed SQLite read model and writes small control-request rows;
  builds and Tirion run in worker processes; SSE fan-out with heartbeats and `Last-Event-ID`; token
  buckets for GitHub and backoff for SonarQube; at most 50 open cases per workspace per night.
- **Auth:** GitHub OAuth for the UI plus per-workspace API tokens; a public read-only demo workspace for
  judges. Fallback: one admin token (the data model stays multi-tenant).
- **Targets:** API p95 < 100 ms with 8 busy workers; live log delay < 1 s; resume < 10 s after restart.

---

## 5. The case lifecycle (Jenkins-style stages)

Every unit of work is a **case**. Every case is one Omega workflow run with seven stages. Each stage is
a workflow step, checkpointed when it finishes; side effects inside a stage are journaled activities.

| # | Stage | What happens | Can be "not needed" |
|---|---|---|---|
| 1 | **Trigger** | Case created from schedule / new commit / failed Action / Sonar queue / PR event / Hunter lead. Fingerprint computed, seen-before looked up, budget checked | No |
| 2 | **Screen** | Sentinel checks commits, dependency changes, tripwire paths, secrets and prompt injection. Verdict `clear`, `caution` or `quarantine` | No. Quarantine skips stages 3–6: nothing runs |
| 3 | **Reproduce** | Build/tests in Docker with `--network none`, tests 3×. Exact failing output recorded | No (if it doesn't reproduce: "could not reproduce", report, stop) |
| 4 | **Investigate** | Detective: classify, explain "Why" with log evidence, Night Bisect if a last-green commit exists. Hunter: find bugs and prove them with failing tests | Bisect skipped with no green baseline |
| 5 | **Change** | Tirion writes the fix on branch `nightcrawler/<case-id>` in a worktree | Yes (report-only cases: flaky, majors, refused, infra, review-only) |
| 6 | **Verify** | Guard re-check → build + tests 3× → Witness (web apps) → Sonar check clean → push → **draft PR** to `night-integration` → SonarQube Cloud PR gate → Future AGI eval → proof receipt. One retry with feedback | Yes if no change |
| 7 | **Deliver** | Promote (mark ready, merge into `night-integration`) or park ("Needs you"); PR review (comments only); comments and labels; report entry | No (always writes to the report) |

Which stages run for each case kind: `docs/architecture.md` §5.

**Statuses** (UI colours, always with an icon or label): `done` (green), `running` (amber, pulsing),
`needs_person` (amber outline), `failed` (red), `skipped` (grey dashed, "not needed for this case").

### Failure classification (Investigate)
`compile_error` · `test_failure` · `flaky_test` · `dependency_break` · `sonar_issue` · `infra_error`
(sandbox, network, timeouts: never "fixed", only reported) · `unknown`. Other case kinds come from their
trigger, not from classification: `pr_review`, `repo_bug`, `security_alert`.

### Night Bisect (signature feature)
- Precondition: a last-green commit is known (`repos` table, per workspace).
- Bisects between last green and HEAD with only the failing build/test command.
- **Each probe is its own journaled activity** (`bisect-probe-<n>`: commit, result, duration). After a
  crash, finished probes are replayed from the journal, not re-run.
- Output: first bad commit (SHA, author, message, files changed) in the UI "Changes" panel and the report.
- Budget: `bisect.maxProbes` and `bisect.maxMinutes` per case.

---

## 6. The Omega crew (10 agents)

| Agent | Role | Input → Output | Omega construct | Model |
|---|---|---|---|---|
| **Watchman** | Schedules the night per workspace, watches repos and GitHub, creates cases | events → `Case` | `OmegaDurableTaskSchedule` + `omegaDurableTaskScheduleDueState`; `createWorkQueue().enqueue`; `@omega/gateway` signed webhooks | None |
| **Sentinel** | Screens commits, PR heads and dependency changes before anything runs | `Case` → `ScreenVerdict` | Workflow `toolStep` (Screen); journaled checks; Omega `screenBrowserContent` for injection; audit ledger | None |
| **Historian** | Learns from merged and rejected PRs and their reviews | PRs → `Lesson[]` | Night-level `learn` job; Omega memory (`FileMemoryStore`, provenance stamping, explainable recall, write gate, expiry) | Yes (`tools: []`) |
| **Reproducer** | Runs build/tests in the sandbox, 3× | `Case` → `ReproResult` | Workflow `toolStep`; journaled activities; `DockerSandbox` (`network: "none"`) | None |
| **Detective** | Classifies, explains "Why", runs Night Bisect | `ReproResult` → `Diagnosis` | `agentStep` with read-only tools behind the default-deny authorizer; structured output; probe activities | Yes |
| **Hunter** | Finds bugs in PRs and in the repo; has Tirion write a failing test to prove each | `ReproResult` + Sonar + lessons → `Finding[]` | `agentStep` with read-only tools; proof runs as journaled activities in `DockerSandbox` | Yes |
| **Fixer** | Calls Tirion headless with the diagnosis | `Diagnosis` → `ChangeSet` | `SubagentSupervisor` + `createShellSubagentProfile` + `FileSubagentSessionStore` + `LocalSandbox`; Tirion admitted via `omega delegated-work code-worker-admit` | Tirion |
| **Witness** | Runs the app and drives Chromium through journeys, before and after the fix | `ChangeSet` → `WitnessResult` (screenshots, video, trace, frames) | Omega `createGovernedBrowserAgent` (`allowedOrigins` = the app), `createRecordingBrowserSessionProvider`; journaled journeys | Optional |
| **Verifier** | Guard re-check, tests 3×, Witness result, Sonar check, Cloud PR gate, Future AGI eval, promotion decision | `ChangeSet` → `Verdict` | Journaled activities; `createOmegaEvidenceProofReceipt`, `createPromotionLedger`, `decidePromotion` | Eval judge |
| **Courier** | Delivers via the allowed GitHub actions (PR text in the repo's style, reviews as comments), writes the report | `Verdict` → PR/review/issue/comment + report | `agentStep` for wording; journaled activities; authorizer + audit ledger | Yes (wording) |

Handoffs are typed with Zod (`src/schemas/`). Each agent's output is checkpointed before the next agent
starts. Agent steps always set `tools: []` or an explicit list (an agent step with no `tools` key is
offered every registered tool).

### Calling Tirion (the Fixer)
The Omega subagent profile runs this in the case worktree, with the task on stdin:

```bash
tirion -C "$WORKTREE" --prompt - \
  --format result-json --result-file "$CASE_DIR/tirion-result.json" \
  --access workspace --prompt-permission-mode fail-on-ask \
  --shell-sandbox required --allow-network=deny \
  --timeout 900 --max-model-requests 40 \
  --mcp-config @"$CASE_DIR/tirion-mcp.json" \
  --extra-instructions "$(cat "$CASE_DIR/guard-rules.md")" --ephemeral
```

- Env: nothing inherited. A non-secret allowlist (`HOME`, `USER`, `TMPDIR`, `LANG`, and a `PATH` built from fixed
  folders plus where `claude` and `tirion` are), and secrets through `LocalSandbox.secretEnv` only: the model key named in our Tirion settings
  (`TIRION_SETTINGS_PATH`; a hosted model for the Fixer) and a read-only `SONARQUBE_TOKEN`.
  `tirion-mcp.json` starts the SonarQube MCP Server (`sonarsource/sonarqube-mcp`, pinned tag) and the run
  allows its read tools through permission rules in the worker's settings TOML:
  `allow = ["MCP(mcp__sonarqube__*)"]` plus `deny` for `change_*`, `create_*`, `toggle_*`, `delete_*` and
  `update_*` (deny wins; checked with `tirion permissions check`, `docs/research.md` §8). Don't use
  `--allow-tool` for this: it hides every tool that doesn't match, built-in ones included. The `TIRION_VORTEX_*` variables are added only for an organization that has Vortex.
- The prompt includes: the diagnosis, the failing output, the culprit diff (if any), the top recalled
  lessons with their source PRs, the guard rules ("don't edit existing tests", "max 200 changed lines",
  "don't touch workflows, wrappers or build plugins"), and "keep SonarQube checks passing". Repo text
  inside the prompt is quoted and labelled as data.
- **Proof tests:** for a Hunter lead, Tirion gets a narrower task ("write one new test file that fails
  if and only if this bug exists; change nothing else"), and the guard refuses any diff that touches a
  non-test file.
- Read `exit_classification`, `outcome.status` and `usage.session` (cost into the workspace ledger).
  The ChangeSet comes from the worktree (`git diff --numstat` against the base), never from the model's
  own summary. No `--output-schema`: local models refuse it on turns that offer tools. Exit `75` means the provider connection was
  lost: one safe rerun.
- After Tirion exits, the **guard re-checks the diff** no matter what Tirion said.

---

## 7. Durability and no-repeat rules (the pull-the-plug test)

1. **Four levels of saved progress** (details in `docs/architecture.md` §6): night (schedule epoch),
   case (queue lease), stage (workflow checkpoint, temp file + rename) and sub-step (journaled activity
   with an idempotency key that includes the workspace).
2. **Case ID = fingerprint:** `case_id = sha256(workspaceId + repo + kind + normalized_signature).slice(0, 12)`.
   - Compile: first error code + file path (no line numbers).
   - Tests: sorted list of failing test IDs.
   - Upgrade: `groupId:artifactId@fromVersion->toVersion`.
   - Sonar: issue key.
   - PR review: `pr:<number>:<headSha>`; each finding: `sha256(rule or pattern + file + normalized snippet).slice(0, 40)`.
   - Repo bug: the finding's fingerprint (never reported twice across nights).
   - Security alert: `sec:<commitSha or coordinate>:<checkId>`.
   - Learn job: `learn:<repo>:<lastMergedPr>`.
3. **Branch name = case ID:** `nightcrawler/<case-id>`.
4. **Check before every side effect** (for the gap between GitHub saying yes and the journal saying done):
   - PR: search open PRs with head `nightcrawler/<case-id>`; reuse if found.
   - Issue/comment: search for the hidden marker `<!-- nightcrawler:<case-id>:<action> -->`; skip if found.
   - Push: compare the remote branch SHA with the local commit; skip if equal.
   - Merge into `night-integration`: skip if the head SHA is already an ancestor.
5. **Every side effect is logged** in `runs/<ws>/<date>.jsonl` with `caseId`, `step`, `action`, `result`, `idempotentSkip`.
6. **Resume message** (log, UI banner, report): `Resumed case 3f9a2c1d at Verify (stage 6 of 7). Skipped 5 finished stages and 5 finished steps.`
7. **Stop:** `nightcrawler stop` writes `state/STOP`; workers finish the current sub-step and exit. `kill -9` must also be safe: that's the real test.
8. **Fast resume:** worker ids are stable per host (`<host>-w1`…). Omega's queue frees a dead worker's case only when its lease window ends, so we use a 15 s window renewed every 5 s; a killed case continues within about 15 s, and the log says it's waiting.
9. **`npm run plug-test`**: real `SIGKILL` mid-step, restart, wait, then count duplicates on GitHub and in the journal. Must print `duplicates: 0`.

---

## 8. Guard layer (enforced in code, not prompts)

`src/guard/` builds Omega pre-action authorizers
(`composePreActionAuthorizers(createDefaultDenyPreActionAuthorizer(...), rules)`), so anything without a
rule is denied. Every allow and deny goes to the workspace's HMAC-chained audit ledger
(`createSyscallTable`, `capabilitySet`, `FileOmegaAuditLogStore`). A refused call is logged and the case
goes to "Needs you".

- **Existing tests and test config are read-only.** Adding new test files is allowed.
- **Secrets:** never read `.env`, `*.pem`, `*.key`, `**/secrets/**`; never send them to a model; scrub tokens from logs.
- **Diff cap:** fixes over 200 changed lines are refused and parked with a plan.
- **Branches:** commits only to `nightcrawler/*` and `night-integration`. Never the default branch. Never force-push: a retry adds a commit.
- **GitHub write actions that exist:** `openDraftPR`, `updatePrBody` (only the body of our own `nightcrawler/*` PR into `night-integration`, and never one a person edited), `openIssue`, `comment`, `addLabel`, `postReview` (its `event` is the literal type `"COMMENT"`), pushes to `nightcrawler/*` (including the evidence branch `nightcrawler/evidence`), and a guarded `mergeIntoNightIntegration` (only when the Cloud gate passed and the promotion kernel said promote). **Merge to main, approve, request-changes, force-push and branch deletion have no code at all.**
- **Nothing runs before Screen.** A quarantined case never reaches Docker, Tirion or Chromium (a test proves it).
- **Tripwire paths are off limits to Tirion:** CI workflows, build wrappers, git hooks, new build plugins or repositories, lifecycle scripts. Upgrade cases may change version numbers only.
- **Proof-first:** no `repo_bug` PR and no "confirmed" review comment without a new test that failed on the code before the fix.
- **Repo content is data:** code, PR text, commit messages and review comments are quoted, labelled input to models; a case flagged for prompt injection runs its model steps with no write tools.
- **Budgets:** per case (30 steps, $1.00) and per workspace per night ($8.00). Omega's spend ledger for Omega's model calls; Tirion's `usage.session` recorded into the same workspace ledger. Over budget → stop the case, report it.
- **Sandbox:** Docker with `--network none`, non-root, `--cap-drop ALL`, `no-new-privileges`, read-only root, no Docker socket and no secrets in the environment, for builds and tests. The upgrade stage downloads packages in a separate step with network, then tests run offline against the cached dependencies. Witness runs the app and Chromium on an internal Docker network with no internet.
- **Timeouts** on every external call; retries with backoff only for idempotent reads.
- **Tokens:** a fine-grained GitHub token per workspace, scoped to its repos.

---

## 9. Configuration file (our "Jenkinsfile")

`nightcrawler.yml` in the crew repo, one block per workspace (validated with Zod at start-up):

```yaml
workspaces:
  - id: petclinic-team
    weight: 1                       # fair-share weight in the queue
    maxConcurrentCases: 2
    members: [{ github: Kanhaiya76618, role: owner }]
    secrets:                        # names only; values come from env or the encrypted store
      githubToken: NC_PETCLINIC_GITHUB_TOKEN
      sonarToken: NC_PETCLINIC_SONAR_TOKEN
      modelKey: NC_PETCLINIC_MODEL_KEY
    budgets:
      perCase: { steps: 30, usd: 1.0 }
      perNight: { usd: 8.0 }
    schedule: { cadence: daily, at: "23:00", tz: Asia/Kolkata }
    deliver:
      autoMergeTo: night-integration
      report: [discord, markdown, ui]
      discordWebhook: NC_PETCLINIC_DISCORD_WEBHOOK
    repos:
      - name: petclinic-night
        github: Kanhaiya76618/spring-petclinic-night
        sandbox: { image: maven:3.9-eclipse-temurin-17, network: false, cpus: 2, memory: 3g }
        commands:
          build: ./mvnw -q -DskipTests compile
          test: ./mvnw -q test
        tests: { paths: ["src/test/**"], retries: 3, modifyExisting: false, addNew: true }
        upgrades: { order: [patch, minor], major: report-only }
        bisect: { maxProbes: 12, maxMinutes: 60 }
        sonar: { organization: <sonar-org>, projectKey: <target-project-key>, gate: required }
        eval: { minScore: 0.7 }
        guard:
          maxDiffLines: 200
          forbiddenPaths: [".env", "**/*.pem", "**/*.key", "**/secrets/**"]
        learn: { mergedPrs: 50, lessonTtlDays: 90 }
        hunt:
          prs: { enabled: true, maxPerNight: 10, maxFindingsPerPr: 3, fixSuggestions: false }
          repo: { enabled: true, maxCandidates: 5, requireFailingTest: true }
        sentinel:
          requireSignedCommits: false     # true: unsigned commits on the default branch are "caution"
          dependencyCooldownHours: 72
          maintainers: [Kanhaiya76618]    # known logins, for look-alike checks
        witness:
          image: mcr.microsoft.com/playwright   # pin the tag to the installed Playwright version
          app: { start: "java -jar target/*.jar", port: 8080, ready: "/" }
          journeys: [witness/journeys/petclinic-night/find-owner.ts, witness/journeys/petclinic-night/add-visit.ts]
          record: { video: true, trace: true, fps: 5, size: { width: 960, height: 540 } }
  - id: crew-self
    weight: 1
    maxConcurrentCases: 1
    # ... the crew's own repo, Sonar improvements only
```

A target repo may also carry `.nightcrawler.yml` on its default branch that can only **tighten** guard settings.

---

## 10. Integrations

| Tool | Used for | Notes |
|---|---|---|
| **Omega** | Crew, workflow checkpoints, journaled side effects, fair queue, schedule, subagent supervisor, authorizers, audit, budgets, receipts | Recipes 39, 41, 42, 43, 09, 14, 19, 52, 53, 59; names in `docs/research.md` §2 |
| **Tirion** | Builds the project; the Fixer's worker; checks its own code with the SonarQube MCP Server (Vortex only if an organization has it) | Headless flags in §6; `research.md` §3 and §8 |
| **SonarQube Cloud** (OSS plan) | Gate on both repos; source of improvement issues; PR gate in Verify | `api/issues/search`, `api/project_pull_requests/list` (match the head SHA), `api/qualitygates/project_status`; the target scans with `sonar-maven-plugin:sonar` |
| **SonarQube MCP Server** | Gate 4: local analysis of changed files; Tirion's rule and issue lookups | Docker `sonarsource/sonarqube-mcp` (pin a tag), `SONARQUBE_TOKEN`, `SONARQUBE_ORG`; source-available licence; `analyze_code_snippet` is marked deprecated upstream |
| **Future AGI** | Traces of every agent run (native in Omega); eval of each fix | `FI_API_KEY`, `FI_SECRET_KEY`, `OMEGA_FI_CAPTURE_CONTENT=true`, `FI_PROJECT_NAME=nightcrawler-<ws>`; evals via `@future-agi/agent-learning-kit` 0.4.1 (`EvalTemplateManager` + `Evaluator.submit`; offline `HybridEvaluator`) |
| **GitHub** | Events, PRs, issues | Octokit; only the write actions in §8; ETags and a token bucket |
| **Docker** | Sandbox | Omega `DockerSandbox` (rootful daemon only; Omega refuses rootless); on macOS keep the lid open and run `caffeinate -dims` for the 6-hour run |
| **Discord/Slack webhook** | Morning report | Plus markdown file and UI page |
| **Omega memory** | Historian lessons with provenance, explainable recall, write gate, expiry | `@future-agi/omega-memory`; recipes 22, 25, 29, 32, 33 |
| **Omega browser** | Witness: governed Chromium sessions, origin allowlist, recorded events | `@future-agi/omega-browser-tools-provider` 1.5.0 (experimental; depends on `playwright` 1.65.1 exactly). Optional: journeys use plain Playwright |
| **Playwright** | Journeys, screencast frames and video, trace files | Pin **1.65.1** everywhere; image `mcr.microsoft.com/playwright:v1.65.1-noble` with `--init --ipc=host`; start `page.screencast` before `context.tracing` |
| **OSV.dev** | Malicious (`MAL-`) and vulnerable packages | `POST https://api.osv.dev/v1/querybatch`, Maven names as `group:artifact` |
| **gitleaks** | Secrets added in new commits | `gitleaks git --log-opts="<base>..<head>" --redact --report-format json`; image `ghcr.io/gitleaks/gitleaks:v8.30.1`; exit 1 when leaks are found |

---

## 11. Data model

Storage layout is in `docs/architecture.md` §10. Domain types:

```ts
type StageName = "trigger" | "screen" | "reproduce" | "investigate" | "change" | "verify" | "deliver";
type StageStatus = "pending" | "running" | "done" | "needs_person" | "failed" | "skipped";
type CaseType = "compile_error" | "test_failure" | "flaky_test" | "dependency_break" | "sonar_issue"
  | "pr_review" | "repo_bug" | "security_alert" | "infra_error" | "unknown";
type Role = "owner" | "operator" | "viewer";

interface Workspace { id: string; name: string; weight: number; maxConcurrentCases: number; budgets: Budgets; }
interface Member { workspaceId: string; githubLogin: string; role: Role; }

interface Case {
  id: string;               // fingerprint (12 hex chars)
  workspaceId: string;
  repo: string;
  type: CaseType;
  title: string;            // "CI failed: tests at f0c9066"
  priority: 0 | 1 | 2 | 3 | 4;
  createdAt: string; night: string;
  stages: Record<StageName, StageResult>;
  culprit?: { sha: string; author: string; message: string; files: string[] };
  branch?: string; prUrl?: string; issueUrl?: string;
  receiptId?: string;       // Omega proof receipt
  cost: { usd: number; steps: number; model: string; tirionUsd: number };
  seenBefore: { count: number; firstSeen: string };
}

interface StageResult {
  status: StageStatus;
  startedAt?: string; endedAt?: string; durationMs?: number;
  why?: string;
  evidence?: { label: string; logRef: string; excerpt: string }[];
  substeps?: { name: string; status: StageStatus; detail?: string; replayed?: boolean }[];
  resumedFromCrash?: boolean;
}

interface ScreenVerdict {
  verdict: "clear" | "caution" | "quarantine";
  findings: { check: string; severity: "info" | "caution" | "quarantine"; commit?: string; path?: string;
              detail: string /* never a secret value */; allowlisted?: { by: string; at: string } }[];
}

interface Finding {
  id: string;                       // sha256(rule or pattern + file + normalized snippet), 40 hex chars
  source: "sonar" | "hotspot" | "pattern" | "pr_diff";
  file: string; line?: number; sonarRule?: string; lessonIds?: string[];
  claim: string;                    // what is wrong, in one sentence
  status: "confirmed" | "suspected";
  proof?: { testFile: string; failingOutput: string; passesAfterFix?: boolean };
}

interface Lesson {
  kind: "convention" | "bug_pattern" | "reviewer_preference" | "hotspot" | "rejected_approach";
  text: string; files: string[]; sourcePrs: number[];
  confidence: number; status: "proposed" | "confirmed"; expiresAt: string;
}

interface Narration {               // one JSONL line with event: "narrate"
  agent: string; what: string; why: string;
  source?: { type: "pr" | "sonar" | "log" | "file" | "doc" | "lesson" | "osv"; ref: string; url?: string; excerpt?: string };
}
```

Every `runs/<ws>/<date>.jsonl` line:
`{ ts, ws, night, caseId, agent, stage, step, event, detail, costUsd, idempotentSkip, resumed }`.

---

## 12. Web UI (a dark-grey case console, our own brand)

Our own name, words, logo and colours; nothing copied from another product. Vite + React + TypeScript in
`ui/`, served by `src/api/` (Fastify) reading the read model, with SSE for live logs. The API is read-only
except one write: `POST /api/ws/:ws/stop`, the existing stop control request (`state/STOP`), for a token
holder of the workspace.

**Colours** live in one tokens file (`ui/src/tokens.css`); dark is the default, light is a choice.
Background `#141414`, surface `#1c1c1c`, raised `#242424`, border `#2e2e2e`, text `#e8e8e8`, muted
`#9b9b9b`, one accent: lantern yellow `#f5c84c` (logo, focus rings, selected stage). Status: done green
`#3fb950`, working amber `#d29922` (soft pulse), needs-you amber outline, failed red `#f85149`, not-needed
grey dashed, always with an icon and a text label (WCAG AA). No purple or navy anywhere (a test checks).

**Layout**
1. **Top bar**: moon logo + "NightCrawler", workspace select, "On duty, watching <repo>", crew status
   ("2 workers"), Hide Glim, light/dark, and a red **Stop everything** button that asks "Stop all work
   now?" and then only writes the stop control request.
2. **Cases column** (left): filter tabs (All / CI failures / PRs / Bug hunts), a Needs you link, case cards
   (status chip, short title, time), then **Repo watch**: one timestamped line per Watchman check.
3. **Case card** (main): status chip, title and one line of where it is now; a callout on how it started;
   meta row (Type, Repository, Started, Took, Steps, Cost, Model, tabular numbers); the **run timeline**
   (seven round nodes Trigger → Deliver joined by a line that fills green as stages pass, a small card under
   each, a legend: done, working now, needs you, stopped or failed, not needed for this case); the
   selected **stage panel** (name + chip, "What happened", evidence bullets, collapsible console); the
   **safety strip** (Guard, Budget, Sandbox: Docker with no network, Audit trail, Stop). After a crash a
   banner says "Resumed at Reproduce after restart: skipped 2 finished stages and 9 finished steps".
4. **Narrow screens**: one column; the run timeline turns vertical (circle nodes, green line for done,
   the current node with an inner dot, later stages dimmed).
5. **Tabs** in the same style: Case, **Stage View** (cases × 7 stages, colour + duration, averages on
   top, running cell pulses), **Live console** (SSE, filter by agent and workspace), **Morning report**
   (the Discord message's content, with links), **Night Theatre** (narrated steps with sources and the
   **Chromium player**: play, pause, speed, scrubber).
6. **Empty states**: one plain sentence and what to do next. Skeleton loaders, never a blank page.

Still to build when the API serves their data: Bisect view, Workspace settings (secret *names* only),
Security (Sentinel verdicts, quarantined commits, allowlist) and Lessons (confirm or reject, answer agents).

**Glim, the guide**: a flat, blocky SVG character (charcoal cube body, one wide visor with two square
lantern-yellow eyes, stubby block legs, a small lantern in one hand). It stands on the run timeline node
of the current stage and hops (~400 ms arc) to the next node when a stage passes; on a failure it sits
and holds up a small red sign; when a case needs you it waves toward the Needs you link; at a finished
Deliver it does a little jump. Its speech bubble says what passed or stopped in the stage's own words
(from narration) plus one fixed line on what happens next; clicking it opens that stage. The first-visit
tour reuses the bubble. With `prefers-reduced-motion` it does not hop, it just appears at the node. It
never covers text or buttons, and "Hide Glim" is remembered. Skill: `.agents/skills/guide-character`.

Buttons that change things only write a control request the crew picks up (today: Stop). The UI never
calls GitHub directly.

---

## 13. Morning report

Delivered to the Discord/Slack webhook + `reports/<ws>/<date>.md` + UI page, one per workspace.
Short, honest, links everywhere. Failures first-class, never hidden.

```
🌙 NightCrawler: night of Dec 21 → 06:30 IST · petclinic-team
Ran 7h 12m unattended · 14 cases · $3.40 of $8.00 budget · 1 crash, resumed

❌ What went wrong (first, always)
  • Fix for case 7c1e failed eval twice (it weakened an assertion), refused and parked
  • 02:14 Docker timeout on one test run; retried, passed

🛡️ Security
  • Quarantined commit 9e1f0aa: author looks like a maintainer but is unsigned, and it adds a build
    plugin that reads the environment and calls out. Nothing from it ran. → case link

⚠️ Needs you
  • Spring Boot 2.7 → 3.x is a major upgrade (javax → jakarta). Too big for a safe night fix; plan in issue #35
  • Flaky: OwnerControllerTests.testProcessFind… failed 1 of 3 runs, 4th night in a row
  • PR #31 waiting for your review

✅ Fixed (draft PRs: tests ×3 + Sonar check clean + SonarQube gate + eval, receipt attached)
  • Compile error after commit a1b2c3d (Night Bisect found it in 6 probes) → PR #31
  • 3 dependency patch upgrades → PR #32, #33, #34

🐞 Bugs found (each proved by a test that failed before the fix)
  • Owner page 500s when an owner has no pets → PR #36 (learned from PR #41; Chromium before/after)
  • PR #12 review: 1 confirmed bug (failing test attached), 1 suspected → review comment
  • Suspected, not proven: 2 (details behind the link)

❓ Questions for you
  • Lesson "controllers return 404 for unknown ids" conflicts with PR #19. Keep it? (took: hint only)

📈 Health: ☀️ ⛅ ☀️  (3 nights: green → red → green)
🔁 03:12 process killed · 03:13 resumed at Verify (stage 6 of 7), skipped 5 finished stages, 0 duplicates
```

Extras if time allows (good for the AirPods bonus): a 30-second voice note of the report (`say` / TTS
to MP3, attached in Discord), and a "shift handover" tone.

---

## 14. Demo video script (≤ 3:00, every scene labelled with its criterion)

| Time | Scene | Criterion label |
|---|---|---|
| 0:00–0:12 | Phone buzzes 6:30 AM: Discord morning report (Security and Bugs found visible) | Hook |
| 0:12–0:40 | Tirion session building a crew piece; SonarQube gate green on `nightPr-ci`; a Sonar issue fixed in a commit | Use of Tirion + SonarQube |
| 0:40–1:20 | **Night Theatre** (Glim's segments light up stage by stage), one repo bug end to end: lead from a Sonar hotspot + a lesson from PR #41 → Tirion's proof test fails → Tirion fix (narrated, with sources) → Chromium before/after → Sonar check + Cloud gate + eval → draft PR with receipt | Two tools together |
| 1:20–1:55 | **Pull the plug:** real `kill -9` during Verify; restart; banner "Resumed at Verify (stage 6 of 7)"; `plug-test` prints `duplicates: 0`; Future AGI trace | Use of Omega |
| 1:55–2:30 | Trust: Sentinel quarantines the seeded look-alike commit (nothing ran); a PR review with comments only; an edit to an existing test blocked (audit entry); two workspaces side by side | Would a real team trust it |
| 2:30–3:00 | 6h+ `runs/` log scroll, Stage View grid, closing line | Use of Omega + demo |

Record at 1080p with captions. Keep a backup take of the pull-the-plug scene.

---

## 15. Repo layout

```
nightPr-ci/
├─ SPEC.md                    # this file
├─ AGENTS.md                  # rules for Tirion and every coding agent (Tirion reads it)
├─ CLAUDE.md                  # imports AGENTS.md for Claude Code
├─ README.md                  # what it does, setup, one-command run, pull-the-plug how-to, tools used
├─ LICENSE                    # Apache-2.0
├─ nightcrawler.yml           # workspaces and repos ("Jenkinsfile")
├─ .env.example
├─ .agents/skills/            # project skills read by Tirion (.claude/skills links here): Omega, Tirion worker, SonarQube gate, durability, guard, multi-tenant, report, Sentinel, bug hunt, Witness/Theatre, guide
├─ src/
│  ├─ index.ts                # CLI: start | stop | run-now | restart-from <case> <stage> | replay <case> | plug-test
│  ├─ supervisor/             # process supervisor, host lock, lease cleanup
│  ├─ crew/                   # agent specs + roster
│  ├─ workflow/               # case workflow definition, checkpoint saver, resume
│  ├─ stages/                 # trigger, screen, reproduce, investigate (+bisect), change, verify, deliver
│  ├─ sentinel/               # Screen checks: identity, imposter commits, tripwires, exfil patterns, gitleaks, OSV
│  ├─ memory/                 # Historian: PR reader, lesson extraction, Omega memory store per workspace
│  ├─ hunt/                   # Hunter: leads, proof runs, findings, PR review builder
│  ├─ witness/                # app + Chromium containers, journeys runner, screencast, evidence
│  ├─ theatre/                # narration events, frame index, replay API
│  ├─ queue/                  # Omega work queue wrapper, fairness caps
│  ├─ schedule/               # Watchman schedule per workspace
│  ├─ guard/                  # authorizers, rules, audit ledger
│  ├─ tools/                  # docker, git, tirion, sonar, github (allowed actions), evals, notify
│  ├─ tenancy/                # workspaces, members, secrets (encrypted), budgets
│  ├─ schemas/                # Zod schemas for handoffs, config and state
│  ├─ store/                  # SQLite helpers, read-model projector, fingerprints
│  ├─ report/                 # morning report builder
│  └─ api/                    # Fastify HTTP + SSE + auth
├─ ui/                        # Vite + React Jenkins-style UI (incl. Night Theatre and player)
├─ witness/journeys/<repo>/   # Playwright journeys per target repo
├─ runs/                      # JSONL logs (demo workspace committed)
├─ reports/                   # morning reports (committed)
├─ state/                     # git-ignored except samples
├─ replays/
├─ evidence/                  # demo workspace's screenshots and videos (committed, size-capped)
├─ test/                      # unit + integration tests (guard, fingerprints, idempotency, resume, tenancy, fairness)
└─ docs/
   ├─ architecture.md
   ├─ research.md
   ├─ threat-model.md         # what Sentinel and the guard defend against, with sources
   ├─ pull-the-plug.md        # exact steps for judges
   └─ feedback-notes.md       # running notes for the Tirion/Omega feedback form
```

**Tests that must exist** (they also feed Sonar coverage): guard refuses test edits, secrets, big
diffs and the default branch; fingerprint is stable across line-number changes; check-before-act skips
duplicates; resume after a simulated crash skips finished stages and steps; cross-workspace reads are
refused; the fair queue serves workspaces by weight; a workspace at its cap gets no new lease;
a quarantined case never reaches Docker; each Sentinel check fires on its fixture and stays quiet on a
clean commit; a `MAL-` dependency is quarantined; a secret value never reaches a log; a review can only
be `COMMENT`; a proof test diff that touches a non-test file is refused; memory recall never returns
another workspace's lessons; narration events carry a source; Glim's state function maps events to
segment colours and moods, and never shows text that isn't a narration event.

---

## 16. Build plan (written Fri Dec 18, updated Sat Dec 19)

**Never cut:** checkpoints + resume, fingerprints + check-before-act, SonarQube gate, 6h log, morning
report, `workspaceId` everywhere, **the Screen stage (fails closed)**, **keyless `plug-test --replay`**.
**Should (strong for scoring):** Historian lessons in the Tirion prompt and "Learned from" on PRs;
narration events + Theatre text view; Glim (2D first, then 3D); repo bug hunt with proof tests; Witness before/after screenshots.
**Cut first if late:** fix-suggestion PRs into PR branches, model-driven browser exploration, frame
scrubber in the player (keep the video), download allowlist proxy, Unicode-confusable checks, the
lessons confirm UI, OAuth (use one admin token), bisect view, health trend, major-upgrade plans, voice
note, load test.

| Day | Milestone | Done when |
|---|---|---|
| **Fri Dec 18 (tonight)** | M0: Setup. Install Tirion + Omega CLI; connect a model; create both Sonar projects; fork petclinic at `a50bfb6`; add the target's scan workflow; put both SonarQube Cloud orgs on the **OSS plan**; add the SonarQube MCP Server to Tirion; answer open questions Q14–Q17 | Target PR shows a Sonar check; `tirion skills paths` lists `.agents/skills` |
| **Sat Dec 19** | M1: Foundations (Tirion). Supervisor + workers + Omega work queue (SQLite) with workspaces; case workflow with **seven** stub stages and checkpoint saver; journaled activities; JSONL log with narration events; CLI start/stop/run-now; `plug-test` skeleton with `--replay` (no API keys) | `kill -9` mid-run → restart → resume line and `duplicates: 0` |
| **Sun Dec 20** | M2: Real work. **Sentinel core** (identity, tripwires, exfil patterns, gitleaks, OSV; quarantine), Reproducer (DockerSandbox, 3×), Detective (classify + why + Night Bisect), Fixer (Tirion under SubagentSupervisor), guard layer (authorizers + audit). **Night: 2-hour trial** | A real failure gets a Tirion fix with the Sonar check clean; the seeded look-alike commit is quarantined and never runs |
| **Mon Dec 21** | M3: Proof and delivery. Verifier (tests 3×, Cloud PR gate, eval, receipt, one retry), Courier (allowed actions incl. `postReview`, check-before-act), **Historian** (lessons into Omega memory, used in the Tirion prompt and "Learned from"), morning report, API read model + SSE, UI v1 (Dashboard, Stage View, Case page, Theatre text view, Glim in 2D). **Night: 6-hour run #1** | Report arrives; no duplicate PRs after a kill; a PR lists the PRs it learned from |
| **Tue Dec 22** | M4: Bug hunt and polish. **Hunter** (repo mode with proof tests; PR reviews, comments only), **Witness** (app + Chromium, before/after screenshots, video, live frames in the Theatre); fix what broke overnight; second workspace (crew self); UI pipeline graph, Restart from Stage, Replay player, **Glim in 3D**; README + docs. **Night: 6-hour run #2 (backup)** | Judges could run it from the README; one proved bug PR with Chromium before/after |
| **Wed Dec 23** | M5: Ship. Demo video, Sonar gate green on `main`, feedback form, X + LinkedIn posts, star Omega, submit | Submitted by 6 PM IST |

**Overnight checklist:** lid **open** and `caffeinate -dims` (a closed lid sleeps the Mac), or a small
Linux VM; Docker Desktop's Resource Saver off; power plugged in, Docker running, budget
caps set, webhook tested, `git pull` on both repos, start with `nightcrawler start` and don't touch it.

---

## 17. Submission checklist

- [ ] Public repo with LICENSE, created during the hackathon
- [ ] README: what it does, how to run, pull-the-plug steps, seeded breaks disclosed (including the harmless Sentinel test commit), tools used (Tirion main; Claude Code listed)
- [ ] SonarQube Cloud link, quality gate passing on `main` (gate not changed)
- [ ] `runs/` log showing 6+ hours in a row unattended
- [ ] Demo video ≤ 3 min: Tirion building, agents working, pull-the-plug
- [ ] Feedback form on Tirion and Omega
- [ ] X + LinkedIn posts (both tag @SonarSource, @FutureAGI_, @WeMakeDevs; say it's for Night Shift), links in the submission
- [ ] Omega starred on GitHub (HomeView draw)
- [ ] Morning report shown in the demo (AirPods bonus)

---

## 18. Tirion prompts, one per milestone

Paste these into Tirion in the repo folder, in order. Each assumes `AGENTS.md` and this file are read first.

### M1: foundations
```
Read AGENTS.md, SPEC.md, docs/architecture.md and docs/research.md first, and use only Omega names
listed in docs/research.md §2 (import from @future-agi/omega-core).
Create a Node.js 22.18+ TypeScript project (strict mode, ESM, vitest, eslint) for an Omega agent crew.
Install @future-agi/omega-core, @future-agi/omega-sdk, @future-agi/omega-memory and zod. Never install
anything from the @omega scope.
Build milestone M1 from SPEC.md §16:
- src/supervisor: `nightcrawler start` runs api, scheduler and N worker child processes, restarts them
  with backoff, holds state/host.lock, uses stable worker ids, and on start logs "waiting for the old
  lease to expire (<= 15 s)" while Omega's queue frees cases held by this host's dead workers.
- src/queue: Omega createWorkQueue with createWorkQueueSqliteEventStore at state/queue.sqlite, tenantId
  = workspaceId, idempotencyKey = case id, leaseVisibilityMs 15000 with renewLease every 5 s,
  per-workspace concurrency caps.
- src/workflow: the seven stages (trigger, screen, reproduce, investigate, change, verify, deliver) as an
  Omega defineWorkflow run by AgentWorkflowRunner, with stub stages,
  a write-through checkpoint saver (temp file + rename) at state/checkpoints/<ws>/<case>.json and resume.
- Inside stages, side effects as runOmegaDurableTaskEpoch activities on SqliteOmegaDurableTaskJournalStore
  at state/journal.sqlite, with the workspace in the tenancy.
- Fingerprint case ids per SPEC.md §7, a timestamped JSONL log in runs/<ws>/<date>.jsonl (including
  narration events with what, why and source, SPEC.md §11), and the resume message.
- CLI: start, stop, run-now, plug-test. `plug-test --replay` must run with no API keys and no Docker:
  recorded model and Tirion results from replays/ plus Omega's scripted models from
  @future-agi/omega-core/testing, a real SIGKILL mid-stage, a restart, and `duplicates: 0`.
Add unit tests for fingerprints, resume and per-workspace fairness. Add README.md, .env.example,
nightcrawler.yml (Zod-validated) and docs/pull-the-plug.md. Plan first, then build, commit small, and
keep the SonarQube checks passing.
```

### M2: real work
```
Read AGENTS.md, SPEC.md §5, §6 and §8, docs/architecture.md §18 and docs/threat-model.md. Build M2:
the Sentinel Screen stage (commit identity via the GitHub commit verification fields, imposter-commit
reachability in the bare mirror, tripwire paths, exfiltration patterns, gitleaks over the new commit
range with values redacted, OSV querybatch for changed dependencies, prompt-injection flags with
screenBrowserContent from @future-agi/omega-core; verdict clear/caution/quarantine; a quarantined case
skips every later stage until Deliver), with one fixture test per check written first. Then the Reproducer (Omega DockerSandbox, network none,
tests 3x, flaky detection), the Detective (agent step with read-only tools, typed Diagnosis, Night Bisect
with one journaled activity per probe), the Fixer (Tirion headless exactly as SPEC.md §6, run through
Omega SubagentSupervisor + createShellSubagentProfile + FileSubagentSessionStore + LocalSandbox with
inheritEnv false), and the guard layer (Omega composePreActionAuthorizers + createDefaultDenyPreActionAuthorizer,
audit ledger per workspace). Write tests for every guard rule first. Keep SonarQube checks passing.
```

### M3: proof and delivery
```
Read AGENTS.md and SPEC.md §5 (Verify, Deliver), §7, §12 and §13. Build M3: the Verifier (guard re-check,
tests 3x, the Sonar check (SonarQube MCP Server analyze_code_snippet on every changed file, base vs
fix), push, draft PR to night-integration with check-before-act, wait for the SonarQube Cloud PR gate
via api/project_pull_requests/list (match the head SHA) then api/qualitygates/project_status, Future AGI eval, Omega
proof receipt and decidePromotion, one retry with feedback), the Courier (only the GitHub actions in
SPEC.md §8, each a journaled activity with check-before-act), the morning report, the Fastify API with a
SQLite read model and SSE, and UI v1 (Dashboard, Stage View, Case page). Test idempotency of every
GitHub action. Keep SonarQube checks passing.
Also build the Historian from docs/architecture.md §16: read merged and rejected PRs, their files and
reviews (read-only GitHub calls with ETags), extract lessons with a typed schema, and store them in
Omega memory from @future-agi/omega-memory (FileMemoryStore per workspace and repo, provenance stamping,
explainable recall, createMemoryWriteGate, expiresAt). Feed the top lessons into the Tirion prompt and a
"Learned from" list into PR text, and add the Night Theatre text view (narrated steps with source links) and Glim in 2D from
docs/architecture.md §20 (the guideState function with tests first, an SVG body).
```

### M3.5: live wiring
```
Read AGENTS.md and SPEC.md §4, §7, §8, §9 and §10. The crew still runs recorded cases only; make it run live.
1. A live GitHub client that implements the GitHubPort in src/tools/github-port.ts over the REST API with
   fetch (no new dependency). It has exactly the methods the port has: fast-forward push to nightcrawler/*
   branches only, draft PR to night-integration, comment, label, issue, review with the literal event
   "COMMENT", and merge into night-integration only. Before every call, refuse any branch or base that is
   not nightcrawler/* or night-integration, and refuse the target's default branch. Each call is already a
   journaled activity with check-before-act; keep it so. Retry 5xx and secondary rate limits with backoff,
   read ETags for GETs, and never log the token. Tests with a recorded HTTP fake: every refusal, every
   check-before-act, and a crash between the call and the journal write gives no duplicate.
2. Case sources: the nightly schedule from nightcrawler.yml (cron in the workspace's time zone, fair
   across workspaces) and GitHub polling of the target repo (red checks on night-integration, new Sonar
   issues, open PRs to review), both turning into cases on the existing fair queue, deduplicated by
   fingerprint so the same failure never makes two cases.
3. Secrets: load the env names nightcrawler.yml lists from the process environment (dotenv-style .env
   read once at startup by our own small parser, no new dependency); fail fast with a plain message
   naming the missing variable, never its value. The Sentinel's tripwires stay in front of everything.
4. `npx nightcrawler start --live` uses the live adapters (Docker reproducer, Tirion, git, OSV, gitleaks,
   SonarQube, GitHub) instead of the replay ones; without --live it stays on replay so tests need no keys.
   Add `npx nightcrawler doctor` that checks each live adapter can be reached (Docker running, tirion on
   PATH, tokens set, GitHub token can read the target and has no admin or workflows scope) and prints a
   table.
Tests first for: branch refusals, dedup by fingerprint, schedule fairness, missing-secret messages.
Update the README "what works" table. Keep SonarQube checks passing and plug-test at duplicates: 0.
```

### M4: bug hunt and Witness
```
Read AGENTS.md, SPEC.md §3, §6, §8 and §12, and docs/architecture.md §17 and §19. Build the Hunter:
leads from SonarQube issues and hotspots, Historian hotspots and past bug patterns; for each lead, Tirion
writes one new failing test (the guard refuses any change to a non-test file); confirmed findings become
repo_bug cases or a PR review whose event is the literal "COMMENT", with a hidden marker per finding.
Build the Witness: an internal Docker network with the app container and a Playwright Chromium container,
journeys from witness/journeys/<repo>/, before/after screenshots, page.screencast video and JPEG frames,
a trace.zip, using plain Playwright 1.65.1 connected to a mcr.microsoft.com/playwright:v1.65.1-noble
container (start page.screencast before context.tracing).
Each journey run is a journaled activity. Serve frames as static files and send only their URLs over
SSE; cap Chromium runs with a host-wide browserSlots semaphore. Add the replay player to the Theatre.
Tests first for: COMMENT-only reviews, finding fingerprints, proof-test guard, browser slot fairness.
Keep SonarQube checks passing.
```

### M4b: Glim, the guide (3D)
```
Read AGENTS.md, SPEC.md §12, docs/architecture.md §20 and .agents/skills/guide-character/SKILL.md.
Build Glim in ui/src/guide/: reuse the guideState function from M3 (pure, tested), then a 3D body with
three and @react-three/fiber using procedural geometry only (a head with a visor and headlamp, seven
glass-like segments whose glow follows the seven stage statuses, eye shapes for moods). Lazy-load it as
its own chunk, cap the pixel ratio at 1.5, render on demand when idle and at most 30 fps while
animating, stop when the tab is hidden, and fall back to the 2D SVG without WebGL or with
prefers-reduced-motion. Bubbles show only narration events with their source links and are mirrored in
an aria-live region. Add the five-stop first-visit tour (skip and Esc always work). Check the two new
dependencies first (npm, maintainers, install scripts). Keep SonarQube checks passing.
```

---

## 19. Open questions and team split

Open questions with fallbacks: [`docs/research.md`](docs/research.md#open-questions) (Q1–Q17).

If you're a team, split by folder: (1) supervisor/queue/workflow/stages, (2) guard/tools/tenancy and
sentinel, (3) api/ui/theatre and witness, (4) memory/hunt, target fork, demo, report and social posts.
