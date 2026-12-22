# NightCrawler architecture

> Status: design v3.1, 2026-12-19 (after checking the research report: [`research.md`](research.md) §8). Every Omega and Tirion name below was checked against the real
> source and docs: see [`research.md`](research.md). Product spec: [`../SPEC.md`](../SPEC.md).
> Threat model: [`threat-model.md`](threat-model.md).
>
> **Part 1 (§1–15)** is the CI crew. **Part 2 (§16–20)**, added in v3, covers learning from merged PRs
> (Historian), bug hunting in PRs and the repo (Hunter), supply-chain and trojan defence (Sentinel),
> the Chromium proof and live view (Witness and the Night Theatre), and Glim, the guide (§20). Part 1 already includes the
> new agents and the new Screen stage.

NightCrawler is an overnight CI crew. While a team sleeps, it builds their repos, catches compile
errors, failing tests, flaky tests and broken dependency upgrades, finds the commit that broke things
(Night Bisect), has **Tirion** write the fix, proves the fix with tests, Tirion's in-loop SonarQube
analysis, the SonarQube Cloud PR gate and a Future AGI evaluation, and leaves an honest morning report.
It also hunts bugs in open PRs and in the repo (and proves each one with a failing test before it
says a word), learns how the team works from its merged PRs, refuses to run look-alike or tampered
commits and dependencies, and shows its work live in a real Chromium browser.
It runs on **Omega** and serves **many teams at once** without one team's night slowing another's.

---

## 1. Goals, non-goals and service levels

**Goals**
1. Fix what is safe to fix, prove every fix, and report everything else honestly.
2. Survive `kill -9` at any moment and continue without redoing finished work or duplicating a PR,
   comment or merge.
3. Serve many workspaces (teams) and many repos at once, with fair sharing, hard isolation and a UI
   that stays fast while builds run.
4. Make the two sponsor tools load-bearing: every code change goes through Tirion, and nothing merges
   until SonarQube passes it.
5. Nothing from a target repo runs until Sentinel has screened it, and what runs never sees a secret.
6. Show the work: every step is narrated with its source (log line, PR, Sonar rule, lesson), and web
   apps are checked in a real Chromium that people can watch live or replay.

**Non-goals (this hackathon)**
- Merging to anyone's `main`. Humans merge. The only automated merge is into `night-integration`.
- Fixing infrastructure errors. Those are reported, never "fixed".
- Running untrusted third-party code with network access. Builds and tests run with `--network none`.
- Approving or blocking anyone's PR. PR reviews are comments only (`event: "COMMENT"`).

**Service levels we design and test for**

| Signal | Target | How |
|---|---|---|
| UI/API p95 latency | < 100 ms with 8 workers busy | API reads an indexed SQLite read model and never builds, clones or calls a model |
| Live log delay (SSE) | < 1 s | Event table tailed by row id; one stream per tab; heartbeats |
| Resume after `kill -9` + restart | First step running again in < 10 s | Stable worker ids; the host expires its own dead leases on start |
| Duplicate side effects after a crash | 0 | Journaled activities + check-before-act, counted by `npm run plug-test` |
| One tenant's burst delay on others | ≤ one case slot | Weighted fair queue + per-tenant concurrency cap |
| Unattended run | ≥ 6 h in a row | Process supervisor with restart backoff; agents never wait on a person |
| Screen before run | 100% of new commits, PR heads and dependency changes | Screen is stage 2 of the workflow, before Reproduce; a test proves a quarantined case never reaches Docker |
| Live view delay | < 1.5 s at ≤ 5 fps | Frames written to disk, SSE sends only their URLs |

---

## 2. System context

```mermaid
flowchart LR
  subgraph People
    dev["Developers in many workspaces"]
  end
  subgraph NightCrawler
    ui["Web UI (Vite + React)"]
    api["API + SSE (Fastify)"]
    sched["Scheduler / Watchman"]
    workers["Worker pool (N processes)<br/>runs the Omega crew"]
    store[("state/ SQLite WAL + checkpoints<br/>runs/ JSONL logs")]
  end
  subgraph Outside
    gh["GitHub: repos, Actions, PRs"]
    sonar["SonarQube Cloud"]
    tirion["Tirion CLI (headless)<br/>+ SonarQube MCP Server"]
    model["Model provider or Ollama"]
    fagi["Future AGI: traces + evals"]
    docker["Docker (network none)"]
    chromium["Chromium via Playwright<br/>internal Docker network"]
    osv["OSV.dev<br/>malicious + vulnerable packages"]
    chat["Discord / Slack webhook"]
  end
  dev -->|browser| ui --> api
  api <--> store
  sched --> store
  workers <--> store
  gh -->|signed webhook / poll| sched
  workers --> docker
  workers --> tirion --> model
  tirion -.->|in-loop analysis| sonar
  workers -->|allowed write actions only| gh
  workers -->|Witness journeys| chromium
  workers -->|Sentinel dependency checks| osv
  gh -->|PR analysis via Action| sonar
  workers -->|gate + issues API| sonar
  workers -->|evals| fagi
  workers -.->|Omega native trace sink| fagi
  workers -->|morning report| chat
```

---

## 3. Runtime topology

One command, `nightcrawler start`, starts a small **process supervisor** that runs everything else as
child processes and restarts any that die (exponential backoff, capped at 30 s). Work happens in
separate processes so a heavy Maven build or a 15-minute Tirion session never blocks the API's
event loop.

| Process | Count | Does | Never does |
|---|---|---|---|
| `supervisor` | 1 per host | Starts and restarts children; holds the host lock (`state/host.lock`); on start, waits (≤ 15 s, logged) for leases held by this host's dead worker ids to expire; forwards `SIGTERM` for a clean stop | Any case work |
| `api` | 1+ per host | REST read model, SSE live log, writes **control requests** (Run now, Stop, Restart from stage, Replay) as rows the crew picks up; serves the UI | Clone, build, call GitHub writes, call a model |
| `scheduler` | 1 per cluster (leader by lease) | Every 60 s: per workspace, asks Omega's schedule if tonight is due; polls or receives GitHub events; enqueues cases; runs the projector that builds the read model | Long work |
| `worker` | N per host (default `max(1, cpus/2)`, max 8) | Leases one case at a time from the fair queue, runs the case workflow, renews its lease while working, settles it | Serve HTTP |

Workers also start the per-case containers: build/test containers, and for Witness an app container
plus a Chromium container on an internal network (§19). A host-wide `browserSlots` semaphore (default
2) caps Chromium runs, because browsers are the heaviest thing we start.

Stopping: `nightcrawler stop` writes `state/STOP` and a control request. Workers finish the current
sub-step, save, and exit. `kill -9` is also safe (§6). A `kill -9` of the supervisor alone takes its children with it:
each holds an IPC channel to the supervisor, and when that closes it kills the programs it started, removes its own
containers (found by a label) and exits as in a crash.

```mermaid
flowchart TB
  sup["nightcrawler start = supervisor<br/>host lock, restarts, lease cleanup"]
  sup --> api["api :8787"]
  sup --> sch["scheduler + projector"]
  sup --> w1["worker-1"]
  sup --> w2["worker-2"]
  sup --> wn["worker-N"]
  w1 & w2 & wn -->|lease / renew / complete| q[("queue.sqlite<br/>Omega work queue")]
  w1 & w2 & wn -->|activities| j[("journal.sqlite<br/>Omega task journal")]
  w1 & w2 & wn -->|checkpoints| cp[("checkpoints/ws-id/case-id.json")]
  w1 & w2 & wn -->|events| nc[("nc.sqlite<br/>domain + read model")]
  sch --> q
  api -->|read only + control requests| nc
```

---

## 4. The crew: ten agents, each on a real Omega construct

| Agent | Job | Omega construct | Model? |
|---|---|---|---|
| **Watchman** | Decides tonight is due per workspace, watches repos and failed Actions, creates cases with fingerprint ids | `OmegaDurableTaskSchedule` + `omegaDurableTaskScheduleDueState` (epoch = due time, so a night runs once); `createWorkQueue().enqueue({ tenantId, idempotencyKey: caseId, priority })`; signed webhooks via `@omega/gateway` | No |
| **Sentinel** | Screens every new commit, PR head and dependency change **before anything runs**: commit identity and signatures, imposter commits, tripwire paths, exfiltration patterns, added secrets, malicious or look-alike dependencies, prompt injection (§18) | Workflow `toolStep` (stage 2, Screen) whose checks are journaled activities; deterministic code, no model; flags from Omega's `screenBrowserContent`; findings in the audit ledger | No |
| **Historian** | Reads merged (and rejected) PRs and their reviews, and turns them into lessons with sources (§16) | Night-level `learn` job on the work queue; Omega memory: `FileMemoryStore` + `createProvenanceStampingMemoryStore` + `createExplainableMemoryStore`, writes through `createMemoryWriteGate`, each workspace sees only its own records through `createTenantScopedMemoryStore` | Yes (summaries, `tools: []`) |
| **Reproducer** | Builds and runs tests 3× in Docker with no network; records exact failing output and flaky flags | Workflow `toolStep` whose sub-steps are journaled activities (`runOmegaDurableTaskEpoch`) running in Omega's `DockerSandbox` with `network: "none"`, `memory`, `cpus` | No |
| **Detective** | Classifies the failure, explains "Why" with log evidence, runs Night Bisect | `agentStep` with a read-only tool allowlist behind the default-deny authorizer; typed `Diagnosis` via structured output; each bisect probe is its own journaled activity | Yes |
| **Hunter** | Finds bugs in open PRs and in the repo from SonarQube findings, Historian hotspots and past bug patterns; proves each one with a new failing test written by Tirion (§17) | `agentStep` with read-only tools; each proof run is a journaled activity in `DockerSandbox`; typed `Finding` output | Yes |
| **Fixer** | Hands the diagnosis to **Tirion** in a git worktree for the case branch | `SubagentSupervisor` + `createShellSubagentProfile({ command: "tirion", args: [...headless flags] })` + `FileSubagentSessionStore` + `LocalSandbox({ inheritEnv: false, secretEnv: [model key, SONARQUBE_TOKEN], confineShell: "off" })` (Tirion's own `--shell-sandbox required` confines its commands; macOS can't nest the two). Tirion admitted first via `omega delegated-work code-worker-admit` | Tirion |
| **Witness** | Runs the built app and drives Chromium through short journeys, before and after the fix; records screenshots, video, trace and frames for the live view (§19) | Omega browser: `createGovernedBrowserAgent` with `allowedOrigins` = the app only, sessions recorded with `createRecordingBrowserSessionProvider` + `createAgentBrowserJsonlStateStore`; journeys as journaled activities | Optional (scripted journeys need none) |
| **Verifier** | Re-checks the diff with the guard, runs build + tests 3×, runs the Sonar check on the changed files, waits for the SonarQube Cloud PR gate, runs the Future AGI eval, decides promotion | Journaled activities; `createOmegaEvidenceProofReceipt` + `createPromotionLedger` + `decidePromotion` (the kernel refuses self-graded evidence: Tirion can't certify its own fix) | Eval judge |
| **Courier** | The only agent with GitHub write tools (the list in §8), always check-before-act; writes PR text in the repo's own style, PR reviews (comments only) and the morning report | `agentStep` for wording; side effects as journaled activities; tools behind the authorizer and the audit ledger | Yes (wording) |

Handoffs are typed with Zod (`src/schemas/`): `Case → ScreenVerdict → ReproResult → Diagnosis | Finding[]
→ ChangeSet → Verdict → Delivery`, plus `Lesson` records from the Historian. Each output is saved (checkpoint) before the next agent starts, and Omega's trace shows each
agent id, so the Future AGI trace view reads like the crew roster.

---

## 5. The case pipeline (one Omega workflow per case)

```mermaid
flowchart LR
  T["1 Trigger<br/>fingerprint, seen-before,<br/>budget check"] --> S["2 Screen<br/>Sentinel: commits, deps,<br/>tripwires, secrets"]
  S -->|quarantine: nothing runs| D
  S --> R["3 Reproduce<br/>Docker, no net, 3 runs"]
  R -->|did not reproduce| D
  R --> I["4 Investigate<br/>Detective: classify + why<br/>Hunter: find + prove"]
  I -->|last green known| B["Night Bisect<br/>1 activity per probe"]
  B --> C
  I -->|no baseline| C["5 Change<br/>Tirion in worktree"]
  I -->|report-only: flaky, major,<br/>infra, too big, review only| D
  C --> V["6 Verify<br/>guard, tests x3, Witness,<br/>Sonar check, draft PR, Sonar gate, eval"]
  V -->|fail, 1st time: feedback| C
  V --> D["7 Deliver<br/>promote or park,<br/>review, report entry"]
```

**Which stages run, per case kind**

| Kind | Screen | Reproduce | Investigate | Change | Verify | Deliver |
|---|---|---|---|---|---|---|
| `compile_error`, `test_failure`, `dependency_break` | ✓ | ✓ | Detective (+ bisect) | Tirion | all gates | draft PR |
| `flaky_test`, `infra_error` | ✓ | ✓ | Detective | skipped | skipped | report |
| `sonar_issue` | ✓ | no tests: the issue is read again and must be open (type `BUG` stops here: it needs a failing test) | Detective | Tirion | all gates, plus the issue gone from its file and no new issue of any severity | draft PR |
| `pr_review` (§17.1) | ✓ | ✓ on the PR's merge ref | Hunter: find + prove | skipped (or a suggestion PR) | skipped | COMMENT review |
| `repo_bug` (§17.2) | ✓ | ✓ | Hunter: prove with a failing test | Tirion | all gates (new test must pass) | draft PR with bug report |
| `security_alert` (§18) | quarantine | skipped | skipped | skipped | skipped | label, comment, report |

Stage results use the statuses `pending`, `running`, `done`, `needs_person`, `failed` and `skipped`
("not needed for this case"). Edges with conditions are workflow `edges`, so a skipped stage is a
recorded decision, not a missing record.

**Why a workflow plus journals, not one or the other.** A workflow checkpoint is saved after each
superstep, which gives stage-level resume and the "stage 6 of 7" message. But the step that was
running at the crash runs again. So every side effect *inside* a stage is a journaled activity with an
idempotency key: when Verify runs again, its finished test runs, push and PR open are replayed from the
journal in milliseconds, and only the unfinished sub-step really runs.

**Inside Verify (order matters).** Local gates run first, so nothing reaches GitHub that we already
know is bad:
1. Guard re-checks the diff (test files untouched, ≤ 200 lines, no forbidden or tripwire paths, branch prefix).
2. Build + tests 3× in Docker. For a `repo_bug`, the new regression test must fail on the base commit
   and pass on the fix.
3. Witness (web apps): journeys pass on the fix branch, no 5xx, no new console errors; before/after
   evidence saved (§19).
4. The Sonar check: the SonarQube MCP Server's `analyze_code_snippet` on each changed file, at the base
   and at the fix. Any new issue of major severity or worse fails the gate. Our code runs it, not Tirion.
   If the server is unreachable the gate is `skipped` (grey), never passed: with `sonar.gate: required` (the default)
   the PR stays a draft and the case waits in Needs you with the reason; with `advisory` it is only recorded. The same
   goes for a Cloud gate that gave no answer, and the merge itself always needs the Cloud gate's pass. For an
   organization with Vortex (paid), Tirion's `vortex.analysis.change_status == "clean"` is also required.
5. Push a new commit to `nightcrawler/<caseId>` (never force-push; a retry adds a commit).
6. Open a **draft** PR targeting `night-integration` (check-before-act on head branch).
7. Wait until `api/project_pull_requests/list` shows that PR analysed at the head SHA, then read
   `api/qualitygates/project_status?pullRequest=`.
8. Future AGI eval: does it fix the root cause, is it minimal, does it weaken any test, does it follow
   the repo conventions it was given.
9. Build an Omega proof receipt from 1 to 8 and ask `decidePromotion`.

**Retry once.** If 2, 3, 4, 7 or 8 fail, the failing evidence (test output, Sonar issues, eval reason) goes
back to Tirion for one more attempt on the same branch. A second failure parks the case with its plan
in "Needs you".

---

## 6. Durability: the pull-the-plug design

Saved progress lives at four nested levels. Each level answers "what already happened?" without
asking the outside world, and the last line of defence asks the outside world anyway.

| Level | Omega construct | Key | What a restart does |
|---|---|---|---|
| Night | `OmegaDurableTaskSchedule` due state | `scheduleId::taskId::epochId` (epoch = due time) | Same night is never queued twice |
| Case | Work queue item, leased with renewals | `(tenantId, caseId)` | Expired lease returns the case to the queue; the next worker continues it |
| Stage | Workflow checkpoint (write-through, temp file + rename) | `checkpoints/<ws>/<caseId>.json` | `runner.resume(...)` starts at `nextNodeIds` with saved outputs |
| Sub-step | Journaled activity (`runOmegaDurableTaskEpoch`) | hash(task, epoch, step, tenancy) | Succeeded steps are replayed, not re-run. A step journaled `started` but not finished goes through `planOmegaDurableTaskRecovery`, then check-before-act |

**Check-before-act** (for the gap between "GitHub said yes" and "journal wrote succeeded"):
- PR: search open PRs with head `nightcrawler/<caseId>`; reuse if found.
- Issue or comment: search for the hidden marker `<!-- nightcrawler:<caseId>:<action> -->`; skip if found.
- Push: compare the remote branch SHA with the local commit; skip if equal.
- Merge into `night-integration`: check whether the PR's head SHA is already an ancestor of the branch.

```mermaid
sequenceDiagram
  autonumber
  participant J as Judge
  participant S as supervisor
  participant W as worker-2
  participant Q as work queue
  participant CP as checkpoint
  participant JR as journal
  participant GH as GitHub
  W->>Q: lease case 3f9a2c1d (renews every 20 s)
  W->>CP: after Trigger, Screen, Reproduce, Investigate, Change
  W->>JR: Verify: tests x3 succeeded, push succeeded
  W->>JR: open draft PR: started
  W->>GH: POST pull request
  J->>S: kill -9 (whole process group)
  Note over W,GH: PR exists on GitHub, journal still says started
  J->>S: nightcrawler start
  S->>Q: wait ≤ 15 s until the dead worker's lease window ends
  W->>Q: lease case 3f9a2c1d again
  W->>CP: load: completed 5 stages, next = verify
  W->>JR: replay: tests x3, push = succeeded (skipped)
  W->>GH: check-before-act: PR with head nightcrawler/3f9a2c1d? yes
  W->>JR: open draft PR: succeeded (reused #31)
  W-->>J: "Resumed case 3f9a2c1d at Verify (stage 6 of 7). Skipped 5 finished stages and 5 finished steps."
```

The resume line is printed to the console, the JSONL log, a UI banner and the morning report.

**`npm run plug-test`** (for judges, one command): starts the crew on a fixture case, waits until a
named sub-step is running, sends a real `SIGKILL` to the process group, restarts, waits for the case to
finish, then counts PRs, comments, pushes and merges on GitHub and in the journal. It prints the resume
line and `duplicates: 0`, or fails.

---

## 7. Verification chain: why this is "Best" tier

```mermaid
flowchart LR
  F["Tirion fix"] --> G1["Gate 1: guard<br/>(code, not prompt)"]
  G1 --> G2["Gate 2: tests x3<br/>Docker, no net"]
  G2 --> GW["Gate 3: Witness<br/>Chromium journeys, before/after"]
  GW --> G3["Gate 4: Sonar check<br/>SonarQube MCP, changed files"]
  G3 --> P["push + draft PR"]
  P --> G4["Gate 5: SonarQube Cloud<br/>PR quality gate"]
  G4 --> G5["Gate 6: Future AGI eval<br/>root cause, minimal, tests intact"]
  G5 --> PR["Omega proof receipt +<br/>decidePromotion"]
  PR -->|promote| M["merge into night-integration<br/>PR marked ready for a human"]
  PR -->|refuse| N["stays draft, Needs you"]
```

- Every code change goes through Tirion. No agent has a file-edit tool of its own.
- Nothing merges anywhere until SonarQube passes it (gate 5), and nothing is even pushed until the
  Sonar check of the changed files is clean (gate 4). Tirion also has the SonarQube MCP Server's
  read-only tools in its loop, so it checks its own work before it finishes.
- SonarQube results also *drive* work: when a repo is green, Watchman turns open SonarQube issues into
  `sonar_issue` cases (the "Better" tier), Hunter uses Sonar's bugs, vulnerabilities and hotspots as
  leads it then proves, PR reviews quote Sonar's analysis of that PR, and the crew repo's own Sonar
  issues are fixed in visible commits with the rule key in the message.

---

## 8. Guard layer (enforced in code)

Two layers, both in front of every tool call:
1. **Omega pre-action authorizers**: `composePreActionAuthorizers(createDefaultDenyPreActionAuthorizer(...), nightcrawlerRules)`.
   Anything without an explicit rule is denied.
2. **Capability grants and the audit ledger**: `createSyscallTable` + `capabilitySet` per agent and per
   workspace; every allow and deny goes to an HMAC-chained `FileOmegaAuditLogStore` per workspace
   (`omega audit` can verify it).

Rules (each has a unit test):
- Existing test files and test config are read-only. New test files are allowed.
- Forbidden paths are never read or sent to a model: `.env`, `*.pem`, `*.key`, `**/secrets/**`. Tokens are scrubbed from logs.
- Diffs over 200 changed lines are refused and parked with a plan.
- Commits only on `nightcrawler/*` and `night-integration`. Never the default branch.
- GitHub write actions that exist: `openDraftPR`, `updatePrBody` (our own case PR's body, never one a person edited), `openIssue`, `comment`, `addLabel`, `postReview`
  (its `event` field is the literal type `"COMMENT"`, so approve and request-changes can't be written),
  pushes to `nightcrawler/*` (including the evidence branch `nightcrawler/evidence`), plus one guarded
  `mergeIntoNightIntegration`. Merge to main, approve, force-push and branch deletion have **no code path**.
- Tripwire paths are off limits to Tirion in every case: CI workflows, build wrappers, git hooks,
  new build plugins or repositories, lifecycle scripts (§18). Dependency-upgrade cases may change
  version numbers only.
- Repo content is data, never instructions: code, PR text, commit messages, review comments and
  dependency metadata go to models as quoted, labelled input. A case whose content Sentinel flagged for
  prompt injection runs its model steps with no write tools.
- Budgets per case (30 steps, $1.00) and per workspace per night ($8.00). Omega's spend ledger caps
  Omega's own model calls. Tirion's cost (`usage.session` from its result JSON) is recorded into the
  same workspace ledger after each run, and the Fixer refuses to start when the ledger can't cover the
  next run's cap.
- Tirion runs with `--access workspace --prompt-permission-mode fail-on-ask --shell-sandbox required
  --allow-network=deny --timeout`, and the guard re-checks its diff regardless of what it says.

---

## 9. Multi-user and multi-tenant design

### 9.1 Tenancy model

```mermaid
erDiagram
  WORKSPACE ||--o{ MEMBER : has
  WORKSPACE ||--o{ REPO : owns
  WORKSPACE ||--o{ NIGHT : runs
  WORKSPACE ||--|| BUDGET : has
  WORKSPACE ||--o{ SECRET_REF : holds
  REPO ||--o{ CASE : produces
  NIGHT ||--o{ CASE : contains
  CASE ||--|{ STAGE_RESULT : has
  CASE ||--o{ EVENT : logs
  CASE ||--o{ RECEIPT : proves
```

- **Workspace** = tenant (a team or a person). Every row, file path, queue item, journal key, audit
  ledger, trace project and log file carries the `workspaceId`. This is cheap to do on day 1 and very
  expensive to add later, so it is in M1.
- **Member** roles: `owner` (configure repos, secrets, budgets), `operator` (Run now, Stop, Restart from
  stage, Replay), `viewer` (read).
- **Repo** config comes from the workspace's `nightcrawler.yml` entry (Zod-validated). A repo may also
  carry `.nightcrawler.yml` on its default branch that can only **tighten** guard settings.

### 9.2 Isolation

| Resource | How workspaces are kept apart |
|---|---|
| Data | `workspaceId` on every row; every API query takes it from the session, never from the request; a test proves cross-workspace reads return 404 |
| Files | `work/<ws>/<case>/` worktrees, `cache/<ws>/` mirrors and dependency caches, `checkpoints/<ws>/`, `runs/<ws>/` |
| Journal and queue | Omega `tenancy` in every journal key; `tenantId` on every queue item, so per-tenant dedup and fairness are native |
| Secrets | Stored per workspace, encrypted at rest (AES-256-GCM with a host master key from env); given only to the one process that needs them; Tirion gets only its model key and a read-only SonarQube token through `secretEnv` |
| Compute | One Docker container per build/test run with `--network none`, `--cpus`, `--memory`, `--pids-limit`, read-only root + tmpfs, wall-clock timeout |
| Money | One spend ledger per workspace per night |
| Audit | One HMAC-chained audit ledger per workspace |
| Traces | `FI_PROJECT_NAME=nightcrawler-<ws>` so Future AGI projects don't mix |

### 9.3 Fairness and "no lag"

1. **Fair queue.** Omega's work queue leases by priority, then the workspace with the fewest active
   leases for its weight, then the oldest case. Priorities: P0 default branch red, P1 failing PR,
   P2 compile/test failure on a branch, P3 dependency upgrade, P4 SonarQube improvement.
2. **Per-workspace concurrency cap** (default 2 cases at once). A worker leases with
   `lease(workerId, { tenantId })` only for workspaces under their cap, so one big workspace can never
   hold every worker.
3. **Per-host resource cap.** Worker count and Docker concurrency follow CPU and RAM; a semaphore caps
   running containers (default = workers).
4. **The API does no heavy work.** It reads a projected SQLite read model (WAL mode, indexed on
   `(workspace_id, night, status)`), so dashboard queries are single-digit milliseconds while builds run.
   Writes from the UI are small control-request rows.
5. **Live logs without polling storms.** One SSE stream per browser tab, server-side fan-out from the
   event table by row id, `Last-Event-ID` resume, a 15 s heartbeat, and a slow client gets a "reload"
   event instead of an unbounded buffer.
6. **Cheap git.** One bare mirror per repo, fetched once per night; `git worktree add` per case;
   worktrees removed after Deliver; a disk quota per workspace.
7. **Outside rate limits.** A token bucket per GitHub token (5,000 requests/hour) with ETag conditional
   GETs; SonarQube polling with exponential backoff and 429 handling; webhooks preferred over polling.
8. **Backpressure.** At most 50 open cases per workspace per night; the rest are summarised in the
   report ("12 more SonarQube issues waiting") rather than queued forever.
9. **Load test** (M4): 3 workspaces × 10 cases, 4 workers, a k6 or autocannon run against the API.
   Pass = p95 < 100 ms and fair-share counts within ±1 of weights.

### 9.4 Authentication

- Hackathon: GitHub OAuth for the UI (session cookie, `SameSite=Lax`, CSRF token on control requests)
  and per-workspace API tokens for the CLI. A read-only demo workspace is public so judges can click
  around.
- Fallback if time is short: a single admin token plus the public read-only demo workspace. The data
  model stays multi-tenant either way.

---

## 10. Storage layout

All on local disk for one host, all crash-safe. SQLite files use WAL mode and `busy_timeout`.

```text
state/
  host.lock                      # supervisor's host lock (pid + worker ids)
  STOP                           # graceful stop request
  queue.sqlite                   # Omega work queue event store (cases, leases, dead letters)
  journal.sqlite                 # Omega durable task journal (activities, idempotency keys)
  nc.sqlite                      # workspaces, repos, nights, cases, stage_results, events, receipts, control_requests, budgets
  checkpoints/<ws>/<caseId>.json # Omega workflow checkpoints (temp file + rename)
  subagents/<ws>/sessions.json   # Omega FileSubagentSessionStore (Tirion sessions)
  audit/<ws>.ledger              # Omega HMAC-chained audit ledger
  secrets.sqlite                 # encrypted per-workspace secrets
work/<ws>/<caseId>/              # git worktree for the case branch (deleted after Deliver)
cache/<ws>/mirrors/<repo>.git    # bare mirrors
cache/<ws>/deps/<repo>/          # Maven/npm caches mounted read-only into the offline test run
runs/<ws>/<YYYY-MM-DD>.jsonl     # timestamped event log (the demo workspace's log is committed)
reports/<ws>/<YYYY-MM-DD>.md     # morning reports
replays/<ws>/<caseId>/           # recorded model and Tirion sessions for Replay
state/memory/<ws>/<repo>.json    # Omega FileMemoryStore: Historian lessons with provenance and expiry
state/browser/<ws>/              # Omega browser session JSONL (every navigation, click, read)
state/sentinel/<ws>/<repo>.json  # known maintainers, allowlisted findings (who, when), last screened SHA
evidence/<ws>/<caseId>/          # screenshots, frames/, video.webm, trace.zip, sentinel.json, proof test output
```

Every JSONL line: `{ ts, ws, night, caseId, agent, stage, step, event, detail, costUsd, idempotentSkip, resumed }`.
Narration lines add `what`, `why` and `source` (§19.2).

---

## 11. Observability

- **Future AGI traces** with no code: set `FI_API_KEY`, `FI_SECRET_KEY`, `OMEGA_FI_CAPTURE_CONTENT=true`
  (content is redacted) and `FI_PROJECT_NAME`. Every agent run, tool call and handoff appears in Future
  AGI. Set `OTEL_EXPORTER_OTLP_ENDPOINT` to also send to another collector.
- **JSONL night log** for judges, readable with `jq`.
- **Metrics** on `/metrics` (Prometheus text): queue depth per workspace, lease age, stage durations,
  container count, spend per workspace, API latency, SSE clients.
- **Health**: `/healthz` (process up) and `/readyz` (SQLite writable, Docker reachable, queue readable).

---

## 12. Failure modes

| Failure | What happens |
|---|---|
| Process killed (`kill -9`, power loss, closed terminal) | §6: resume from checkpoint and journal; no duplicates |
| Worker hangs | Lease stops renewing, expires, case goes to another worker; Omega subagent timeout kills Tirion |
| Docker daemon down | `infra_error` case, reported, never "fixed"; scheduler backs off |
| Tirion exits `75` (provider lost) | Safe rerun once with backoff; then `needs_person` |
| Tirion `permission_fail` or `budget_cap` | Recorded as evidence; case parked with the reason |
| SonarQube Cloud slow or 429 | Journaled wait step with backoff up to the Verify budget; then `needs_person` with the PR link |
| GitHub rate limit | Token bucket waits; reads use ETags |
| Budget exhausted | Case stops cleanly, "over budget" in the report |
| Disk nearly full | Worktrees and old replays pruned; new cases refused with a report line |
| Poison case (fails every attempt) | Omega queue dead-letter list after 3 attempts; shown in "What went wrong" |
| Clock jumps / cron fires twice | Night epoch is the due time, so the same night is not queued twice |
| Sentinel false positive | Case is quarantined with its reasons; a member marks it "expected" in the UI (allowlist entry with who and when), and the next night it runs |
| OSV unreachable | Existing dependencies continue; **new** or changed dependencies are held until a check succeeds (fail closed) |
| App won't start for Witness | Witness gate `failed` with the app log as evidence; the fix is not promoted |
| Chromium crash | Journey re-run once; then the gate is `failed: infra` in the report, never a silent pass |
| Prompt injection in PR or repo text | Flagged by Sentinel; model steps run with no write tools; reported |

---

## 13. Scaling path

1. **Now (hackathon):** one host, SQLite files, N workers. Enough for tens of repos.
2. **Next:** move the work queue to Omega's Postgres event store (`process-queue/postgres-store.ts`)
   and the domain tables to Postgres; run workers on several hosts.
3. **Then:** Omega tenant leases (recipe 73) pin each workspace to one host at a time with fencing
   tokens, so a stale host can't write; a small router sends UI traffic to the owner host.

---

## 14. Scorecard traceability

| Points | Criterion | What we build | Evidence a judge can open |
|---|---|---|---|
| 25 | Tirion + SonarQube | Tirion writes the project (on video) **and** is the Fixer and the proof-test writer; Sonar check in the loop (SonarQube MCP Server); Cloud PR gate; Sonar issues and hotspots as leads for the Hunter; crew repo gate green with Sonar fixes in history (`fix(<rule>): …`) | Commit history, SonarQube project link, `tirion-result.json` per case, PR gate badge |
| 25 | Omega | Ten agents on workflow, journaled epochs, fair queue, schedule, subagent supervisor, memory with provenance and expiry, governed and recorded browser sessions, authorizers, audit ledger, spend ledger, proof receipts, native Future AGI tracing | `runs/*.jsonl` 6 h+, checkpoint files, journal, memory file, browser session log, audit ledger verify, Future AGI trace link |
| 20 | Work together | Best tier: every change through Tirion; push only after the Sonar check is clean; merge only after Cloud gate + receipt; Sonar finds, Hunter proves, Tirion fixes, Sonar re-checks | Proof receipt on each PR, promotion ledger |
| 20 | Real team would run it | Sentinel screens before anything runs; proof-first bug reports; reviews are comments only; guards in code with tests; no merge-to-main code path; budgets; honest report; multi-tenant fairness and isolation | Guard and Sentinel tests, `plug-test` output, threat model, morning report |
| 10 | Demo | Scenes labelled by criterion; real `kill -9`; live Chromium before/after in the Night Theatre | Video |

---

## 15. Decisions

| # | Decision | Why | Rejected alternative |
|---|---|---|---|
| D1 | Workflow per case + journaled epochs inside stages | Stage-level resume *and* sub-step idempotency; both are first-class Omega features | One long durable run (resumes only after the latest tool turn); hand-rolled state machine (judges score Omega usage) |
| D2 | Omega work queue for cases | Native tenant weights, per-tenant dedup, leases, dead letters, SQLite now and Postgres later | BullMQ/Redis (extra infra, not Omega) |
| D3 | Tirion through Omega's `SubagentSupervisor` | Sessions recorded, timeouts, cancel, replay comparison, env isolation | Raw `child_process` (loses Omega evidence) |
| D4 | Draft PR opened inside Verify | SonarQube Cloud analyses PRs; the gate needs one. Draft + labels keep it honest until promoted | Push-only branch analysis (weaker "nothing merges until Sonar passes" story) |
| D5 | SQLite (WAL) per concern, one host | Crash-safe, zero ops, judges can run it from the README | Postgres from day 1 (more setup for judges) |
| D6 | Separate processes for API and workers | A build or Tirion session can never stall the UI | Single process (simpler, but lags under load) |
| D7 | Multi-tenant data model from M1, OAuth in M4 | Tenancy keys are cheap early and expensive late; auth can be swapped | Single-user first, retrofit later |
| D8 | Claude Code writes docs and plans; Tirion writes the source | Hackathon rule: Tirion is the main build tool, and the video must show it | — |
| D9 | Screen is its own stage, before Reproduce, and fails closed | Builds run other people's code; checking first is the only order that protects the host. A visible stage also shows judges the crew is safe to leave running | Scanning after the build (too late); a sub-step of Trigger (invisible in the pipeline) |
| D10 | Proof-first bug hunting: a new failing test or no claim | Kills false positives, which are what make teams switch bots off; the test becomes the regression test | Model-only review comments |
| D11 | PR reviews are `COMMENT` only, typed as a literal | Approve and request-changes are a human's call; the type system makes the rule impossible to break | A runtime flag |
| D12 | Witness on an internal Docker network, frames on disk, URLs over SSE | Chromium sees only the app; any number of viewers costs almost nothing | Streaming frames over WebSockets from the worker (couples viewers to the run) |
| D13 | Lessons in Omega memory with provenance, expiry and proposed/confirmed status | Every recall can be explained and traced to a PR; stale or poisoned lessons fade or stay hints | A prompt file of rules (no provenance, never expires) |
| D14 | Evidence on an orphan branch `nightcrawler/evidence` in the target fork | PR bodies can show before/after images; stays inside the allowed branch prefix; never part of a PR diff | Committing images to the fix branch (pollutes the diff) |

---

# Part 2: learning, bug hunting, supply-chain defence and the live view

## 16. Historian: learning from merged PRs

Goal: fixes and reviews that look like what this repo's maintainers already accept, and a bug hunt
aimed where bugs actually happened before.

**When.** A night-level `learn` job per repo, before that repo's cases (queue kind `learn`, priority
just above P4). It is incremental: the journal keeps the last merged PR number read. The first night
reads the last `learn.mergedPrs` merged PRs (default 50).

**What it reads** (GitHub REST, read-only, ETags, through the token bucket):

| Source | Endpoint | Used for |
|---|---|---|
| Merged PRs | `GET /repos/{o}/{r}/pulls?state=closed&sort=updated&direction=desc`, keep `merged_at != null` | Titles, bodies, labels, size, time to merge |
| Files per PR | `GET /repos/{o}/{r}/pulls/{n}/files` | Which files change together; were tests added |
| Reviews | `GET /repos/{o}/{r}/pulls/{n}/reviews` and `/pulls/{n}/comments` | What reviewers ask for |
| Closed without merge | Same list, `merged_at == null` | Approaches that get rejected |
| House style | `.github/pull_request_template.md`, `CONTRIBUTING.md` on the default branch | PR text format |

**Two passes.**
1. Deterministic, no model: file churn in bug-fix PRs (labels or titles with fix/bug), the share of PRs
   that add tests, median PR size, commit-message style, common labels.
2. A model step with `tools: []` turns PR text and review comments into lessons with a typed schema.
   PR text is untrusted: Sentinel screens it first (§18), it is passed as quoted data, and a flagged PR
   is skipped and reported.

**Lesson** (Zod): `{ kind: "convention" | "bug_pattern" | "reviewer_preference" | "hotspot" |
"rejected_approach", text, files[], sourcePrs[], confidence, status: "proposed" | "confirmed", expiresAt }`.

**Stored in Omega memory**, one store per workspace and repo:
- `FileMemoryStore` at `state/memory/<ws>/<repo>.json`, wrapped by
  `createProvenanceStampingMemoryStore` (writer `historian`, source `"import"`; the PR URLs go in each
  record's metadata) and `createExplainableMemoryStore`, so every recall can say why a lesson was shown
  (`formatMemoryRecallExplanation`, recipe 29).
- Records use Omega's `workspace` scope with `workspaceId`, and every agent reads through
  `createTenantScopedMemoryStore(store, { workspaceId })`, a fail-closed view that checks every answer
  with the same rule recall uses, so no workspace recalls another's lessons.
- Writes pass `createMemoryWriteGate` (recipe 22), so a secret pasted into a PR never lands in memory.
- Lessons carry `metadata.expiresAt` (default 90 days) and recall skips expired ones (recipe 32).

**Agents propose, people confirm.** New lessons are `proposed`. The UI lists them, and a member can
confirm or reject one (Omega memory promotion queue, recipe 33). Proposed lessons are hints; confirmed
lessons are rules. Nobody waits: each night runs on whatever is there.

**Where lessons are used**
- **Fixer:** the top 5 recalled lessons for the files in play go into Tirion's prompt, with their source PRs.
- **Hunter:** hotspots and bug patterns decide where to look first.
- **Courier:** PR text follows the repo's template; every PR has a "Learned from" list (PR numbers, and why).
- **Verifier:** the eval has one more question: does the fix follow the conventions it was given?

---

## 17. Hunter: bug hunting in PRs and in the repo

Two modes, one rule: **no bug claim without proof.** A finding is `confirmed` only when a new test,
written by Tirion, fails on the current code in the sandbox (and later passes on the fix). Anything else
is `suspected`: reported as such, never turned into a PR.

### 17.1 PR bug hunt (`pr_review` cases)

Trigger: a PR opened or updated on a watched repo (signed webhook, or a poll every 10 minutes). One
case per head SHA.

1. **Screen:** Sentinel checks the PR's commits and dependency changes. Quarantine stops here.
2. **Reproduce:** build + tests 3× on `refs/pull/<n>/merge` in Docker, no network.
3. **Investigate (Hunter):** reads the diff, SonarQube's own analysis of that PR
   (`api/issues/search?pullRequest=<n>`; hotspots: open question Q10), the test results and recalled
   lessons, and lists candidate bugs.
4. **Prove:** for each candidate (at most 3 per PR), Tirion writes one new test file in a scratch
   worktree, and it runs in the sandbox. It fails as predicted → `confirmed`. The proof test stays in
   our evidence; it is never pushed to the author's branch.
5. **Deliver:** one review on the PR with `event: "COMMENT"`: line comments for confirmed findings,
   each with the failing test output, the Sonar rule key if any, and a suggested fix; suspected
   findings in one collapsed section. A hidden marker per finding
   (`<!-- nightcrawler:finding:<id> -->`) means a new push never repeats a comment.
6. **Optional** (`hunt.prs.fixSuggestions`, cut first): a draft PR from `nightcrawler/<caseId>` *into the
   PR's branch* with Tirion's fix, so the author can take it or leave it. We never push to their branch.

### 17.2 Repo bug hunt (`repo_bug` cases)

When the default branch is green and budget remains, Hunter ranks leads:
- SonarQube bugs first, then vulnerabilities and security hotspots, on the default branch (Sonar finds, we prove);
  leads in files the Fixer may not change (such as `.github/workflows`) are dropped;
- Historian hotspots: the files most often touched by past bug-fix PRs;
- pattern siblings: code that looks like a past bug fix ("PR #41 added a null check in
  `OwnerController`; `VetController` has the same pattern without one").

The top `hunt.repo.maxCandidates` (default 5) are proved as in 17.1 step 4. A confirmed bug becomes a
normal case: **Change** (Tirion fixes it; the proof test is kept as a new regression test) → **Verify**
(the new test passes, the full suite passes 3×, Witness, the Sonar check, the Cloud gate, the eval) → a draft PR
with a **bug report**: what is wrong, where, how it was proved (failing output before, passing after),
the PRs it learned from, and improvement notes. Leads that couldn't be proved are listed in the report
under "Suspected, not proven", with their evidence.

**Fingerprints:** `pr_review` = `pr:<n>:<headSha>`; a finding = `sha256(rule or pattern + file +
normalized snippet)`; `repo_bug` = the finding's fingerprint, so the same bug is never reported twice
across nights.

---

## 18. Sentinel: supply-chain and trojan defence

Full threat model, with real incidents and sources: [`threat-model.md`](threat-model.md).

The crew runs other people's code all night: builds, tests, Maven plugins, test fixtures. A commit that
pretends to come from a maintainer, a look-alike dependency or a changed CI workflow can steal secrets
the moment it runs. In March 2025 the compromised `tj-actions/changed-files` Action dumped CI secrets
into build logs; in September 2025 the Shai-Hulud npm worm stole tokens from post-install scripts. So
**nothing from a repo runs until Sentinel has looked at it**, and whatever runs never sees a secret.

**Screen (stage 2 of every case).** Deterministic checks, each a journaled activity:

| Check | How | Verdict when it fires |
|---|---|---|
| Commit identity | GitHub commit `verification.verified` and `reason`; author email not linked to any account (`author: null`); a display name equal or look-alike (edit distance ≤ 2, Unicode confusables) to a known maintainer but a different login; first-time author | `caution`; `quarantine` if a look-alike also touches a tripwire path |
| Imposter commits | Every SHA we're asked to build, and every `uses: owner/repo@<sha>` in workflows, must be reachable from a branch or tag of that repo (checked in our bare mirror), not only from its fork network | `quarantine` |
| Tripwire paths | Changes to `.github/workflows/**` (new `pull_request_target`, `secrets.*` inside `run:`, `curl … \| sh`, new workflow files), build wrappers (`mvnw`, `.mvn/wrapper/*` including `distributionUrl`, `gradlew`, `gradle-wrapper.jar`), new Maven plugins that run code (`exec-maven-plugin`, `maven-antrun-plugin`), new `<repository>` URLs, `package.json` lifecycle scripts, `.npmrc`, git hooks, `.vscode/tasks.json`, Dockerfiles | `caution`; `quarantine` together with an exfiltration pattern |
| Exfiltration patterns | Added code that reads credentials or the environment (`~/.ssh`, `~/.aws`, `~/.npmrc`, `printenv`, whole-environment dumps) **and** opens a network connection; base64 blobs decoded and executed; new binaries or minified blobs in source folders | `quarantine` |
| Secrets added | `gitleaks git` over the new commit range; values are redacted before anything is logged | `quarantine` (the report names the file and rule, never the value) |
| Dependencies | Every added or changed coordinate → OSV `POST /v1/querybatch` (ecosystem `Maven` or `npm`): `MAL-` ids are malicious packages, CVEs are vulnerabilities. Look-alike names checked against the repo's own dependency history. Versions published less than 72 h ago wait a night (OpenSSF: most malicious packages are classified within about 3 days) | `MAL-` → `quarantine`; CVE → `caution`; too new → held |
| Prompt injection | PR text, commit messages and changed comments run through Omega's `screenBrowserContent` | `caution`; the case's model steps lose every write tool |

**Verdicts**
- `clear`: the case continues.
- `caution`: it continues in the strict sandbox, with the reasons on the case page and in the report.
- `quarantine`: Reproduce, Change, Verify and Witness are `skipped`, so **nothing from the commit
  runs**. The case becomes a `security_alert`: first in the report ("🛡️ Security"), a
  `nightcrawler:security-review` label and one plain comment on the PR (no secret, no exploit detail),
  and a "Needs you" entry. A member can mark a finding "expected" in the UI; that becomes an allowlist
  entry with who and when, used from the next night.

**Hardening that still holds if Sentinel misses something**
- Builds and tests: Docker `--network none`, non-root user, `--cap-drop ALL`,
  `--security-opt no-new-privileges`, read-only root + tmpfs, PID/CPU/memory limits, no Docker socket,
  only the worktree (read-write) and the dependency cache (read-only) mounted, **no secrets in the
  container's environment**.
- Dependency download (upgrade cases only): a separate container with network, then tests offline.
  Stretch goal: an allowlisting proxy so the download step reaches only the package registries.
- Tirion: `--allow-network=deny`, `--shell-sandbox required`, `LocalSandbox({ inheritEnv: false })`. Its
  diff is re-checked by the guard, and it may not touch tripwire paths at all.
- The GitHub token lives only in the Courier's process: never in a container, Tirion's environment, a
  prompt or a log.
- Our own repo: GitHub Actions pinned to full commit SHAs, `npm ci` from the lockfile, install scripts
  off where possible, secret scanning in CI, Sonar on every push.

---

## 19. Witness and the Night Theatre (Chromium proof, live view and player)

Two things people see: proof that the app **works in a real browser**, and a live, narrated view of
what the crew is doing and why, like watching a colleague share their screen.

### 19.1 Witness (gate 3 in Verify, web apps only)

- Runs for repos with a `witness:` block. Petclinic is a Spring web app, so it qualifies.
- Per run: an internal Docker network (`docker network create --internal`, no internet), an **app**
  container running the jar built from the case worktree, and a **browser** container (Playwright's
  Chromium image) on the same network. Chromium can reach only `http://app:8080`. Omega's governed
  browser enforces the same boundary in code (`allowedOrigins`), and its session recorder keeps every
  navigation, click and read as a numbered event in a JSONL file
  (`createRecordingBrowserSessionProvider` + `createAgentBrowserJsonlStateStore`), so a crash loses no history.
- **Journeys** are short Playwright scripts in the crew repo (`witness/journeys/<repo>/`): find an
  owner, add a pet, add a visit. A journey passes when its assertions pass, no request returns 5xx, and
  no new console errors appear.
- **Before and after.** For a bug or failing-test fix, the same journey runs on the base commit and on
  the fix branch. Screenshots side by side: before shows the error page, after shows it working.
- **Recording** (Playwright 1.65.1, the version Omega's browser package pins; start the screencast before tracing): `page.screencast.start({ path, onFrame, size, quality })` saves a
  video and hands us JPEG frames; `context.tracing.start({ screenshots: true, snapshots: true })` saves
  `trace.zip` for Playwright's trace viewer.
- Each journey run is a journaled activity (key = case, commit, journey). After a crash it simply runs
  again: the app container is disposable and the evidence paths don't change.
- **Evidence** (screenshots, a short video, the trace) is pushed to the target fork's orphan branch
  `nightcrawler/evidence` under `<caseId>/` (check-before-act by blob SHA, at most 5 MB per case), so PR
  bodies can show the before/after images inline.
- Not a web app, or no `witness:` block: the gate is `skipped` ("not needed for this case").

### 19.2 Night Theatre (live view and player)

- Every agent writes **narration events** next to its normal log lines:
  `{ ts, ws, caseId, agent, event: "narrate", what, why, source: { type: "pr" | "sonar" | "log" | "file" | "doc" | "lesson" | "osv", ref, url, excerpt } }`.
  Example: "Fixer → Tirion is changing `OwnerController.java` because `testShowOwner` throws a
  NullPointerException (log line 212). Null-check style taken from PR #41."
- The **Theatre** page, and a panel on every case page, has three columns:
  1. the narrated steps, each with a link to its source (the "from this document, I changed this" trail);
  2. what is happening right now: Chromium frames while Witness runs, the live diff while Tirion works
     (a read-only `git diff --stat` of the worktree every 3 s), or test output while tests run;
  3. the evidence so far: Sentinel verdict, Sonar results, eval, proof receipt.
- **Player:** any finished case can be replayed from its events and saved frames, with play, pause,
  speed and a scrubber; narration and frames stay in sync by timestamp. "Replay" in the case sidebar
  opens it. This is the Chromium player.
- **No lag for many viewers.** Frames are written to disk at ≤ 5 fps, 960×540, JPEG quality 60, whether
  anyone watches or not. SSE sends only frame URLs (one stream per tab, as for logs), and the API serves
  frames as static files. The host-wide `browserSlots` semaphore (default 2) caps Chromium runs, leased
  fairly per workspace like cases. After a case ends, frames are thinned to one every 2 s; the video and
  trace are kept.

### 19.3 Questions for you (agents ask, nobody waits)

When an agent isn't sure (two lessons disagree, a lead it couldn't prove, whether a flaky test should be
quarantined), it records a **question** with options and the default it took, then carries on.
Questions appear in the report and the UI; an answer becomes a confirmed lesson or an allowlist entry
for the next night. No agent ever waits for a person.

---

## 20. Glim, the guide (v3.1)

A guide that sits in the corner of every page and tells a developer what the crew is doing, the way a
coding agent shows its work as it goes. It's our own character: a **glow-worm** on night shift (a
"nightcrawler" is a worm).

### 20.1 Look
- **Body:** seven rounded, frosted-glass segments that get smaller toward the tail. Each segment is one
  stage (Trigger → Deliver) and glows with that stage's status for the case in view:
  - done: green;
  - running: amber, pulsing;
  - needs a person: amber, blinking;
  - failed: red;
  - skipped: dim grey;
  - not started: unlit.

  The body *is* the pipeline graph.
- **Head:** matte ink-violet, with a wide dark visor like a terminal screen. The eyes are two soft
  rounded bars on the visor. Expressions come from the eye shapes alone, with no mouth or eyebrows:
  - `^ ^` happy;
  - `– –` asleep;
  - `o o` surprised;
  - `> <` alarmed;
  - a blinking cursor `▍` while thinking.
- **Headlamp:** a small lamp on the forehead, warm white normally and red while Sentinel has a commit in
  quarantine.
- **Badge:** a crescent-moon notch in the visor's corner.
- **No limbs.** Poses come from the body: arch, wiggle, curl, hop.

### 20.2 Why it's unique
We compared it with well-known characters and avoided their signature traits:
- Marvel's character of the same name as our product: blue, tailed, teleporting. Glim is none of these.
- The 1980s light-up worm toy: nightcap and plush baby face. Glim has neither.
- The old Office assistant: paperclip with eyes and eyebrows.
- GitHub's octopus-cat mascot, and owls.

The colours, the silhouette and the segments-as-pipeline idea are ours. Before the demo, do a quick
image search for "glow worm mascot" and change any detail that looks close.

### 20.3 Moods (driven by events through one pure function)
| Event | Mood and motion | Bubble (always a narration event) |
|---|---|---|
| idle | slow breathing glow, blinks, sways | none, or the last narration |
| stage running | ripple from head to tail; that segment pulses | the narration for that step |
| model or Tirion call | head tilts, cursor eyes | "Tirion is fixing `OwnerController.java` …" with its source |
| waiting for SonarQube | looks up, slow pulse | "Waiting for SonarQube's PR analysis" |
| gate passed / case done | segments flash green tail to head, small hop, `^ ^` | the result line |
| failed | droops and dims, the failed segment red | what failed, with the log link |
| needs you | raises its head, lamp blinks amber | the "Needs you" item |
| Sentinel quarantine | lamp red, body curls into an S, `> <` | "Quarantined commit a1b2c3d: look-alike author" |
| live stream lost (crash) | curls into a ring, `– –`, slow "z" | "Connection lost, waiting for the crew" |
| resumed | stretches and wakes | "Picked up at Verify (stage 6 of 7). Skipped 5 finished steps." |

`guideState(events) → { mood, segments[7], bubble, lamp }` is a pure function with unit tests.
Glim says only what is in the event stream: every bubble is a narration event with its source link, so it
can't make things up (the honesty rule). Clicking Glim answers "What are you doing?" with the current
step and its sources.

### 20.4 Tour
On a first visit (remembered per user), Glim walks through five stops:
1. the Dashboard queue;
2. a case's pipeline;
3. the Night Theatre;
4. the morning report;
5. the "Needs you" list.

Skip and Esc always work.

### 20.5 Build and performance
- **Code:** `ui/src/guide/`, using React, `three` and `@react-three/fiber`. Geometry is procedural only
  (spheres and capsules, about 5k triangles), so there are no model files, textures or fonts to license.
  The new dependencies go through the supply-chain check.
- **Rendering cost:**
  - one canvas of about 200×200 px, lazy-loaded as its own chunk;
  - device pixel ratio capped at 1.5;
  - renders on demand when idle, and at ≤ 30 fps while animating;
  - stops when the tab is hidden.
- **2D fallback:** an SVG Glim driven by the same function, used without WebGL, with
  `prefers-reduced-motion`, or when the user turns animation off. The 2D version ships first (M3), the 3D
  one in M4.
- **No server cost:** Glim runs entirely in the browser and is driven by the SSE stream the page
  already has, so it adds no server work and no lag however many people watch.
- **Accessibility:**
  - Glim is a button;
  - bubbles are mirrored in an `aria-live="polite"` region;
  - segment meaning is also in text ("Stage 6 of 7, Verify: running");
  - colours are always paired with an icon or label.
