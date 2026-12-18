# NightCrawler: project spec (v2)

> An overnight CI crew. While you sleep it builds your repos, catches compile errors, failing tests,
> flaky tests and broken dependency upgrades, finds the commit that broke things, fixes what it safely
> can with Tirion, proves every fix with tests and SonarQube, and leaves you an honest morning report.
> It serves many teams at once, fairly, without one team's night slowing another's.

- **Hackathon:** Night Shift by WeMakeDevs (sponsors: Sonar and Future AGI)
- **Crew repo:** `github.com/Kanhaiya76618/nightPr-ci` (public). Product name: NightCrawler.
- **Deadline:** Wed, Dec 23, 2026, 11:59 PM IST (aim to submit by 6 PM)
- **Read with:** [`docs/architecture.md`](docs/architecture.md) (the design) and
  [`docs/research.md`](docs/research.md) (verified facts about Omega, Tirion, SonarQube, Future AGI and
  the rules). Every coding session (Tirion or Claude Code) reads `AGENTS.md` and this file first.

### What changed from v1 after research (2026-12-18)

1. **Omega names are verified** against the source. `FileDurableRunStore`, `DurableRunWorker`, `defineCrew`
   exist. We also use `defineWorkflow` + `AgentWorkflowRunner` (stage checkpoints),
   `runOmegaDurableTaskEpoch` (journaled side effects), `createWorkQueue` (multi-tenant fair queue),
   `SubagentSupervisor` (Tirion), pre-action authorizers, the audit ledger, the spend ledger and proof
   receipts. Imports come from `@future-agi/omega-core`. `@omega/*` names are workspace-only and
   must never be installed.
2. **Tirion has SonarQube built into its loop ("Vortex").** The Fixer gates on Tirion's own
   `vortex.analysis.change_status == "clean"` before anything is pushed. That's a fourth Sonar check on
   top of the Cloud PR gate.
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
| 25 | Use of Tirion and SonarQube | Sonar | Tirion builds the project and is the Fixer; Vortex gate in the loop; Cloud PR gate; Sonar issues drive work; visible Sonar fixes in history |
| 25 | Use of Omega | Future AGI | Six agents on real Omega constructs; checkpoints + journals; fair multi-tenant queue; no repeated work; long readable log; traces in Future AGI |
| 20 | How the two work together | Sonar + Future AGI | Best tier: every change through Tirion; nothing pushed until Vortex is clean; nothing merges until the Cloud gate passes and an Omega proof receipt says promote |
| 20 | Would a real team leave it running? | WeMakeDevs | Guards in code with tests, no merge-to-main code path, budgets, multi-tenant isolation, honest report, humans merge |
| 10 | Demo video | WeMakeDevs | Each scene labelled with the criterion it proves |

Tie-break: the "work together" score. Bonuses: best morning report (AirPods per member), best social
post (X + LinkedIn, tag @SonarSource, @FutureAGI_, @WeMakeDevs), Apple HomeView draw (star Omega).

---

## 2. What we learned and how it shapes the design

### From past WeMakeDevs winners
- **Real ops problems win.** CI breakage at night is one.
- **Prove one thing with evidence.** Every fix ships a proof receipt.
- **Break it live.** A real kill button and a one-command plug test.
- **Honesty wins.** The report leads with failures.
- **Named roles with a quality gate.** Six agents; SonarQube is the gate.

### From the prOwl demo video
- **Reproduce before touching anything**, in Docker with no network.
- **Guardrails live in code, not prompts.** Every tool call is checked (Omega authorizers + our rules).
- **Dangerous GitHub actions don't exist.** Merge-to-main, approve, force-push and branch deletion have no code path.
- **Run timeline UI** (Trigger → Reproduce → Investigate → Change → Verify → Deliver) with statuses and a "Why" per stage.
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
4. **Fix with proof**: Tirion fixes; guard, tests ×3, Tirion Vortex, the SonarQube Cloud PR gate and a Future AGI eval must all pass, and an Omega proof receipt records it.
5. **Auto-resume without babysitting**, with no duplicate PRs or comments.
6. **Many teams, one crew**: fair sharing and isolation between workspaces.
7. **Morning report** instead of a wall of red emails.

---

## 3. What NightCrawler handles (the night chores)

| Chore | Trigger | What the crew does | Output |
|---|---|---|---|
| **Compile errors** | Build stage fails | Parse errors into `file:line:message`, reproduce, bisect if it used to compile, Tirion fixes | Draft PR or issue |
| **Failing tests (bugs)** | Tests fail all 3 runs | Reproduce, bisect to the culprit, Tirion fixes the code (never the existing test), may add a regression test | Draft PR naming the culprit commit |
| **Flaky tests** | Tests fail in some runs and pass in others | Record flake rate per test across nights; never auto-skip | "Needs you" entry with flake history; optional quarantine PR marked for review |
| **New version issues** | Dependency upgrade stage | Bump one dependency at a time (patch, then minor); if build/tests break, Tirion adapts the code within the size cap; majors are report-only | Draft PR per upgrade, or a parked migration plan |
| **Improvements** | Build fully green | Pull safe SonarQube issues and fix them | Draft PRs that close Sonar issues |

---

## 4. Architecture

Full design with diagrams: [`docs/architecture.md`](docs/architecture.md). Summary:

- `nightcrawler start` runs a **supervisor** that starts an **api** (Fastify + SSE), a **scheduler**
  (Watchman + read-model projector) and **N workers**, and restarts any that die.
- Workers lease cases from **Omega's work queue** (SQLite), run each case as an **Omega workflow**
  (six stages, checkpointed), and do every side effect as a **journaled Omega activity**.
- The **Fixer** runs **Tirion headless** under Omega's **`SubagentSupervisor`** in a git worktree.
- **Verify** gates on the guard, tests ×3, Tirion Vortex, the SonarQube Cloud PR gate and a Future AGI
  eval, then asks Omega's promotion kernel.
- Omega traces go to **Future AGI** natively.

### 4.1 Two repos, two SonarQube projects
1. **`nightPr-ci`**: the crew (TypeScript, Node 22.18+). Sonar gate must pass on `main`.
2. **Target fork**: default is a fork of `spring-projects/spring-petclinic` (Apache-2.0, Maven, real
   tests, many dependencies) reset to an **older commit**, so dependency upgrades produce real breaks.
   Story: "NightCrawler brings a two-year-old app up to date while you sleep." It needs a GitHub Actions
   workflow that builds, tests and runs `SonarSource/sonarqube-scan-action@v7` on PRs (with
   `fetch-depth: 0`). Pick another target only if it has a test suite, real dependencies, SonarQube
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

Every unit of work is a **case**. Every case is one Omega workflow run with six stages. Each stage is
a workflow step, checkpointed when it finishes; side effects inside a stage are journaled activities.

| # | Stage | What happens | Can be "not needed" |
|---|---|---|---|
| 1 | **Trigger** | Case created from schedule / new commit / failed Action / Sonar queue. Fingerprint computed, seen-before looked up, budget checked | No |
| 2 | **Reproduce** | Build/tests in Docker with `--network none`, tests 3×. Exact failing output recorded | No (if it doesn't reproduce: "could not reproduce", report, stop) |
| 3 | **Investigate** | Classify, explain "Why" with log evidence; Night Bisect if a last-green commit exists | Bisect skipped with no green baseline |
| 4 | **Change** | Tirion writes the fix on branch `nightcrawler/<case-id>` in a worktree | Yes (report-only cases: flaky, majors, refused, infra) |
| 5 | **Verify** | Guard re-check → build + tests 3× → Tirion Vortex clean → push → **draft PR** to `night-integration` → SonarQube Cloud PR gate → Future AGI eval → proof receipt. One retry with feedback | Yes if no change |
| 6 | **Deliver** | Promote (mark ready, merge into `night-integration`) or park ("Needs you"); comments and labels; report entry | No (always writes to the report) |

**Statuses** (UI colours, always with an icon or label): `done` (green), `running` (amber, pulsing),
`needs_person` (amber outline), `failed` (red), `skipped` (grey dashed, "not needed for this case").

### Failure classification (Investigate)
`compile_error` · `test_failure` · `flaky_test` · `dependency_break` · `sonar_issue` · `infra_error`
(sandbox, network, timeouts: never "fixed", only reported) · `unknown`.

### Night Bisect (signature feature)
- Precondition: a last-green commit is known (`repos` table, per workspace).
- Bisects between last green and HEAD with only the failing build/test command.
- **Each probe is its own journaled activity** (`bisect-probe-<n>`: commit, result, duration). After a
  crash, finished probes are replayed from the journal, not re-run.
- Output: first bad commit (SHA, author, message, files changed) in the UI "Changes" panel and the report.
- Budget: `bisect.maxProbes` and `bisect.maxMinutes` per case.

---

## 6. The Omega crew (6 agents)

| Agent | Role | Input → Output | Omega construct | Model |
|---|---|---|---|---|
| **Watchman** | Schedules the night per workspace, watches repos and GitHub, creates cases | events → `Case` | `OmegaDurableTaskSchedule` + `omegaDurableTaskScheduleDueState`; `createWorkQueue().enqueue`; `@omega/gateway` signed webhooks | None |
| **Reproducer** | Runs build/tests in the sandbox, 3× | `Case` → `ReproResult` | Workflow `toolStep`; journaled activities; `DockerSandbox` (`network: "none"`) | None |
| **Detective** | Classifies, explains "Why", runs Night Bisect | `ReproResult` → `Diagnosis` | `agentStep` with read-only tools behind the default-deny authorizer; structured output; probe activities | Yes |
| **Fixer** | Calls Tirion headless with the diagnosis | `Diagnosis` → `ChangeSet` | `SubagentSupervisor` + `createShellSubagentProfile` + `FileSubagentSessionStore` + `LocalSandbox`; Tirion admitted via `omega delegated-work code-worker-admit` | Tirion |
| **Verifier** | Guard re-check, tests 3×, Vortex result, Cloud PR gate, Future AGI eval, promotion decision | `ChangeSet` → `Verdict` | Journaled activities; `createOmegaEvidenceProofReceipt`, `createPromotionLedger`, `decidePromotion` | Eval judge |
| **Courier** | Delivers via the allowed GitHub actions, writes the report | `Verdict` → PR/issue/comment + report | `agentStep` for wording; journaled activities; authorizer + audit ledger | Yes (wording) |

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
  --output-schema @schemas/changeset.schema.json \
  --extra-instructions "$(cat "$CASE_DIR/guard-rules.md")" --ephemeral
```

- Env passed through `LocalSandbox.secretEnv` only: the model key named in our Tirion settings
  (`TIRION_SETTINGS_PATH`) and `TIRION_VORTEX_TOKEN`, `TIRION_VORTEX_CLOUD=eu`,
  `TIRION_VORTEX_ORGANIZATION`, `TIRION_VORTEX_PROJECT`.
- The prompt includes: the diagnosis, the failing output, the culprit diff (if any), the guard rules
  ("don't edit existing tests", "max 200 changed lines"), and "keep SonarQube checks passing".
- Read `exit_classification`, `outcome.status`, `usage.session` (cost into the workspace ledger),
  `structured_output` (the ChangeSet) and `vortex.analysis`. Exit `75` means the provider connection was
  lost: one safe rerun.
- After Tirion exits, the **guard re-checks the diff** no matter what Tirion said.

---

## 7. Durability and no-repeat rules (the pull-the-plug test)

1. **Four levels of saved progress** (details in `docs/architecture.md` §6): night (schedule epoch),
   case (queue lease), stage (workflow checkpoint, temp file + rename) and sub-step (journaled activity
   with an idempotency key that includes the workspace).
2. **Case ID = fingerprint:** `case_id = sha1(workspaceId + repo + kind + normalized_signature).slice(0, 12)`.
   - Compile: first error code + file path (no line numbers).
   - Tests: sorted list of failing test IDs.
   - Upgrade: `groupId:artifactId@fromVersion->toVersion`.
   - Sonar: issue key.
3. **Branch name = case ID:** `nightcrawler/<case-id>`.
4. **Check before every side effect** (for the gap between GitHub saying yes and the journal saying done):
   - PR: search open PRs with head `nightcrawler/<case-id>`; reuse if found.
   - Issue/comment: search for the hidden marker `<!-- nightcrawler:<case-id>:<action> -->`; skip if found.
   - Push: compare the remote branch SHA with the local commit; skip if equal.
   - Merge into `night-integration`: skip if the head SHA is already an ancestor.
5. **Every side effect is logged** in `runs/<ws>/<date>.jsonl` with `caseId`, `step`, `action`, `result`, `idempotentSkip`.
6. **Resume message** (log, UI banner, report): `Resumed case 3f9a2c1d at Verify (stage 5 of 6). Skipped 4 finished stages and 5 finished steps.`
7. **Stop:** `nightcrawler stop` writes `state/STOP`; workers finish the current sub-step and exit. `kill -9` must also be safe: that's the real test.
8. **Fast resume:** worker ids are stable per host (`<host>-w1`…). On start, the supervisor expires leases held by its own dead workers (`expireLeases`) so the case continues within seconds.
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
- **GitHub write actions that exist:** `openDraftPR`, `openIssue`, `comment`, `addLabel`, and a guarded `mergeIntoNightIntegration` (only when the Cloud gate passed and the promotion kernel said promote). **Merge to main, approve, force-push and branch deletion have no code at all.**
- **Budgets:** per case (30 steps, $1.00) and per workspace per night ($8.00). Omega's spend ledger for Omega's model calls; Tirion's `usage.session` recorded into the same workspace ledger. Over budget → stop the case, report it.
- **Sandbox:** Docker with `--network none` for builds and tests. The upgrade stage downloads packages in a separate step with network, then tests run offline against the cached dependencies.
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
| **Tirion** | Builds the project; the Fixer's worker; Vortex SonarQube checks in its loop | Headless flags in §6 and `research.md` §3 |
| **SonarQube Cloud** | Gate on both repos; source of improvement issues; PR gate in Verify | `api/issues/search`, `api/qualitygates/project_status`, `api/ce/activity`; scan action v7 on the target |
| **Future AGI** | Traces of every agent run (native in Omega); eval of each fix | `FI_API_KEY`, `FI_SECRET_KEY`, `OMEGA_FI_CAPTURE_CONTENT=true`, `FI_PROJECT_NAME=nightcrawler-<ws>`; evals via `@future-agi/agent-learning-kit` |
| **GitHub** | Events, PRs, issues | Octokit; only the write actions in §8; ETags and a token bucket |
| **Docker** | Sandbox | Omega `DockerSandbox`; on macOS keep the machine awake (`caffeinate -dimsu`) for the 6-hour run |
| **Discord/Slack webhook** | Morning report | Plus markdown file and UI page |

---

## 11. Data model

Storage layout is in `docs/architecture.md` §10. Domain types:

```ts
type StageName = "trigger" | "reproduce" | "investigate" | "change" | "verify" | "deliver";
type StageStatus = "pending" | "running" | "done" | "needs_person" | "failed" | "skipped";
type CaseType = "compile_error" | "test_failure" | "flaky_test" | "dependency_break" | "sonar_issue" | "infra_error" | "unknown";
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
```

Every `runs/<ws>/<date>.jsonl` line:
`{ ts, ws, night, caseId, agent, stage, step, event, detail, costUsd, idempotentSkip, resumed }`.

---

## 12. Web UI (Jenkins look and feel, our own brand)

Jenkins-inspired layout and conventions with **our own name, logo and colours** (no Jenkins name, butler
or branding). Vite + React + TypeScript in `ui/`, served by `src/api/` (Fastify) reading the read model,
with SSE for live logs. Light and dark mode. Every status colour is paired with an icon or label.

**Layout:** header with product name, **workspace switcher** and search → breadcrumb
(`Dashboard › petclinic-team › petclinic-night › #14`) → left task sidebar → main content.

### Pages
1. **Dashboard**: job table (status dot, weather icon for the last 5 nights, repo, last success, last
   failure, last duration, "Run now"). Side panels: **Night queue** (cases waiting, per workspace, with
   fair-share position) and **Crew** (workers as Jenkins-style executors: idle/busy, which workspace and case).
2. **Repo page**: **Stage View** grid (rows = nights/cases, columns = 6 stages, colour + duration, averages
   on top). Sidebar: Status, Changes, Night reports, Configure (read-only), Health trend, Flaky tests.
3. **Case page** (main demo screen): title, status pill, big result card; meta row (type, repo,
   started, took, steps, cost, model); **pipeline graph**; selected stage panel with "Why", evidence and
   collapsible console; sidebar: Status, Changes (culprit), Console Output, Pipeline Graph, Restart from
   Stage, Replay, Evidence, **Proof receipt**, Sonar (gate + link), **Tirion** (Vortex result, cost), Eval.
   Banner after a crash: "Resumed at Verify after restart: skipped 4 finished stages".
4. **Bisect view**: commits between last green and HEAD as dots; tested ones coloured; culprit highlighted; probe log.
5. **Morning report page**: same content as the Discord message, with links.
6. **Live console**: SSE stream of the night's log, filterable by agent and workspace.
7. **Workspace settings** (owner only): members, repos, budgets, schedule, secret *names* (never values).

Buttons that change things (Run now, Restart from stage, Stop, Kill worker for the demo) only write a
control request the crew picks up. The UI never calls GitHub directly.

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

⚠️ Needs you
  • Spring Boot 2.7 → 3.x is a major upgrade (javax → jakarta). Too big for a safe night fix; plan in issue #35
  • Flaky: OwnerControllerTests.testProcessFind… failed 1 of 3 runs, 4th night in a row
  • PR #31 waiting for your review

✅ Fixed (draft PRs: tests ×3 + Tirion Vortex clean + SonarQube gate + eval, receipt attached)
  • Compile error after commit a1b2c3d (Night Bisect found it in 6 probes) → PR #31
  • 3 dependency patch upgrades → PR #32, #33, #34

📈 Health: ☀️ ⛅ ☀️  (3 nights: green → red → green)
🔁 03:12 process killed · 03:13 resumed at Verify (stage 5 of 6), skipped 4 finished stages, 0 duplicates
```

Extras if time allows (good for the AirPods bonus): a 30-second voice note of the report (`say` / TTS
to MP3, attached in Discord), and a "shift handover" tone.

---

## 14. Demo video script (≤ 3:00, every scene labelled with its criterion)

| Time | Scene | Criterion label |
|---|---|---|
| 0:00–0:15 | Phone buzzes 6:30 AM: Discord morning report | Hook |
| 0:15–0:45 | Tirion session building a crew piece; SonarQube gate green on `nightPr-ci`; a Sonar issue fixed in a commit | Use of Tirion + SonarQube |
| 0:45–1:25 | One case end to end: failed build → reproduce in sandbox → Night Bisect finds culprit → Tirion fix (Vortex clean) → draft PR → Sonar gate + eval pass → proof receipt → merged into `night-integration` | Two tools together |
| 1:25–2:05 | **Pull the plug:** real `kill -9` during Verify; restart; banner "Resumed… skipped 4 finished stages"; `plug-test` prints `duplicates: 0`; Future AGI trace shows the run | Use of Omega |
| 2:05–2:35 | Guardrails: refused 400-line migration (parked with plan); attempt to edit an existing test blocked (audit ledger entry); two workspaces running side by side, fair queue | Would a real team trust it |
| 2:35–3:00 | 6h+ `runs/` log scroll with timestamps, Stage View grid, health trend, closing line | Use of Omega + demo |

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
├─ .claude/skills/            # project skills (Omega, Tirion worker, SonarQube gate, durability, guard, multi-tenant, report)
├─ src/
│  ├─ index.ts                # CLI: start | stop | run-now | restart-from <case> <stage> | replay <case> | plug-test
│  ├─ supervisor/             # process supervisor, host lock, lease cleanup
│  ├─ crew/                   # agent specs + roster
│  ├─ workflow/               # case workflow definition, checkpoint saver, resume
│  ├─ stages/                 # trigger, reproduce, investigate (+bisect), change, verify, deliver
│  ├─ queue/                  # Omega work queue wrapper, fairness caps
│  ├─ schedule/               # Watchman schedule per workspace
│  ├─ guard/                  # authorizers, rules, audit ledger
│  ├─ tools/                  # docker, git, tirion, sonar, github (allowed actions), evals, notify
│  ├─ tenancy/                # workspaces, members, secrets (encrypted), budgets
│  ├─ schemas/                # Zod schemas for handoffs, config and state
│  ├─ store/                  # SQLite helpers, read-model projector, fingerprints
│  ├─ report/                 # morning report builder
│  └─ api/                    # Fastify HTTP + SSE + auth
├─ ui/                        # Vite + React Jenkins-style UI
├─ runs/                      # JSONL logs (demo workspace committed)
├─ reports/                   # morning reports (committed)
├─ state/                     # git-ignored except samples
├─ replays/
├─ test/                      # unit + integration tests (guard, fingerprints, idempotency, resume, tenancy, fairness)
└─ docs/
   ├─ architecture.md
   ├─ research.md
   ├─ pull-the-plug.md        # exact steps for judges
   └─ feedback-notes.md       # running notes for the Tirion/Omega feedback form
```

**Tests that must exist** (they also feed Sonar coverage): guard refuses test edits, secrets, big
diffs and the default branch; fingerprint is stable across line-number changes; check-before-act skips
duplicates; resume after a simulated crash skips finished stages and steps; cross-workspace reads are
refused; the fair queue serves workspaces by weight; a workspace at its cap gets no new lease.

---

## 16. Build plan (today is Fri Dec 18)

**Never cut:** checkpoints + resume, fingerprints + check-before-act, SonarQube gate, 6h log, morning
report, `workspaceId` everywhere.
**Cut first if late:** OAuth (use one admin token), bisect view, health trend, major-upgrade plans,
voice note, load test.

| Day | Milestone | Done when |
|---|---|---|
| **Fri Dec 18 (tonight)** | M0: Setup. Install Tirion + Omega CLI; connect a model; create both Sonar projects; fork petclinic and pick the old commit; add the target's scan workflow; `tirion vortex setup`; answer open questions Q1–Q2 | `tirion vortex status` known; target PR shows a Sonar check |
| **Sat Dec 19** | M1: Foundations (Tirion). Supervisor + workers + Omega work queue (SQLite) with workspaces; case workflow with six stub stages and checkpoint saver; journaled activities; JSONL log; CLI start/stop/run-now; `plug-test` skeleton | `kill -9` mid-run → restart → resume line and `duplicates: 0` |
| **Sun Dec 20** | M2: Real work. Reproducer (DockerSandbox, 3×), Detective (classify + why + Night Bisect), Fixer (Tirion under SubagentSupervisor), guard layer (authorizers + audit). **Night: 2-hour trial** | A real failure gets a Tirion fix on `nightcrawler/<id>` with Vortex clean |
| **Mon Dec 21** | M3: Proof and delivery. Verifier (tests 3×, Cloud PR gate, eval, receipt, one retry), Courier (allowed actions, check-before-act), morning report, API read model + SSE, UI v1 (Dashboard, Stage View, Case page). **Night: 6-hour run #1** | Report arrives; no duplicate PRs after a kill |
| **Tue Dec 22** | M4: Polish. Fix what broke overnight; second workspace (crew self); UI pipeline graph, console, Restart from Stage, Replay, bisect view; auth; load test; README + docs. **Night: 6-hour run #2 (backup)** | Judges could run it from the README |
| **Wed Dec 23** | M5: Ship. Demo video, Sonar gate green on `main`, feedback form, X + LinkedIn posts, star Omega, submit | Submitted by 6 PM IST |

**Overnight checklist:** `caffeinate -dimsu` (or a Linux VM), power plugged in, Docker running, budget
caps set, webhook tested, `git pull` on both repos, start with `nightcrawler start` and don't touch it.

---

## 17. Submission checklist

- [ ] Public repo with LICENSE, created during the hackathon
- [ ] README: what it does, how to run, pull-the-plug steps, seeded breaks disclosed, tools used (Tirion main; Claude Code listed)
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
  with backoff, holds state/host.lock, uses stable worker ids, and on start expires leases held by this
  host's dead workers.
- src/queue: Omega createWorkQueue with createWorkQueueSqliteEventStore at state/queue.sqlite, tenantId
  = workspaceId, idempotencyKey = case id, renewLease heartbeats, per-workspace concurrency caps.
- src/workflow: the six stages as an Omega defineWorkflow run by AgentWorkflowRunner, with stub stages,
  a write-through checkpoint saver (temp file + rename) at state/checkpoints/<ws>/<case>.json and resume.
- Inside stages, side effects as runOmegaDurableTaskEpoch activities on SqliteOmegaDurableTaskJournalStore
  at state/journal.sqlite, with the workspace in the tenancy.
- Fingerprint case ids per SPEC.md §7, a timestamped JSONL log in runs/<ws>/<date>.jsonl, and the
  resume message.
- CLI: start, stop, run-now, plug-test.
Add unit tests for fingerprints, resume and per-workspace fairness. Add README.md, .env.example,
nightcrawler.yml (Zod-validated) and docs/pull-the-plug.md. Plan first, then build, commit small, and
keep the SonarQube checks passing.
```

### M2: real work
```
Read AGENTS.md and SPEC.md §5, §6 and §8. Build M2: the Reproducer (Omega DockerSandbox, network none,
tests 3x, flaky detection), the Detective (agent step with read-only tools, typed Diagnosis, Night Bisect
with one journaled activity per probe), the Fixer (Tirion headless exactly as SPEC.md §6, run through
Omega SubagentSupervisor + createShellSubagentProfile + FileSubagentSessionStore + LocalSandbox with
inheritEnv false), and the guard layer (Omega composePreActionAuthorizers + createDefaultDenyPreActionAuthorizer,
audit ledger per workspace). Write tests for every guard rule first. Keep SonarQube checks passing.
```

### M3: proof and delivery
```
Read AGENTS.md and SPEC.md §5 (Verify, Deliver), §7, §12 and §13. Build M3: the Verifier (guard re-check,
tests 3x, Tirion Vortex result, push, draft PR to night-integration with check-before-act, wait for the
SonarQube Cloud PR gate via api/ce/activity then api/qualitygates/project_status, Future AGI eval, Omega
proof receipt and decidePromotion, one retry with feedback), the Courier (only the GitHub actions in
SPEC.md §8, each a journaled activity with check-before-act), the morning report, the Fastify API with a
SQLite read model and SSE, and UI v1 (Dashboard, Stage View, Case page). Test idempotency of every
GitHub action. Keep SonarQube checks passing.
```

---

## 19. Open questions and team split

Open questions with fallbacks: [`docs/research.md`](docs/research.md#open-questions) (Q1–Q8).

If you're a team, split by folder: (1) supervisor/queue/workflow/stages, (2) guard/tools/tenancy,
(3) api/ui, (4) target fork, demo, report and social posts.
