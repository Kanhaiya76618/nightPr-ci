# NightCrawler architecture

> Status: design v2, 2026-12-18. Every Omega and Tirion name below was checked against the real
> source and docs: see [`research.md`](research.md). Product spec: [`../SPEC.md`](../SPEC.md).

NightCrawler is an overnight CI crew. While a team sleeps, it builds their repos, catches compile
errors, failing tests, flaky tests and broken dependency upgrades, finds the commit that broke things
(Night Bisect), has **Tirion** write the fix, proves the fix with tests, Tirion's in-loop SonarQube
analysis, the SonarQube Cloud PR gate and a Future AGI evaluation, and leaves an honest morning report.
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

**Non-goals (this hackathon)**
- Merging to anyone's `main`. Humans merge. The only automated merge is into `night-integration`.
- Fixing infrastructure errors. Those are reported, never "fixed".
- Running untrusted third-party code with network access. Builds and tests run with `--network none`.

**Service levels we design and test for**

| Signal | Target | How |
|---|---|---|
| UI/API p95 latency | < 100 ms with 8 workers busy | API reads an indexed SQLite read model and never builds, clones or calls a model |
| Live log delay (SSE) | < 1 s | Event table tailed by row id; one stream per tab; heartbeats |
| Resume after `kill -9` + restart | First step running again in < 10 s | Stable worker ids; the host expires its own dead leases on start |
| Duplicate side effects after a crash | 0 | Journaled activities + check-before-act, counted by `npm run plug-test` |
| One tenant's burst delay on others | ≤ one case slot | Weighted fair queue + per-tenant concurrency cap |
| Unattended run | ≥ 6 h in a row | Process supervisor with restart backoff; agents never wait on a person |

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
    tirion["Tirion CLI (headless)<br/>+ Vortex SonarQube checks"]
    model["Model provider or Ollama"]
    fagi["Future AGI: traces + evals"]
    docker["Docker (network none)"]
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
  workers -->|4 allowed write actions| gh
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
| `supervisor` | 1 per host | Starts and restarts children; holds the host lock (`state/host.lock`); on start, expires leases held by this host's dead worker ids; forwards `SIGTERM` for a clean stop | Any case work |
| `api` | 1+ per host | REST read model, SSE live log, writes **control requests** (Run now, Stop, Restart from stage, Replay) as rows the crew picks up; serves the UI | Clone, build, call GitHub writes, call a model |
| `scheduler` | 1 per cluster (leader by lease) | Every 60 s: per workspace, asks Omega's schedule if tonight is due; polls or receives GitHub events; enqueues cases; runs the projector that builds the read model | Long work |
| `worker` | N per host (default `max(1, cpus/2)`, max 8) | Leases one case at a time from the fair queue, runs the case workflow, renews its lease while working, settles it | Serve HTTP |

Stopping: `nightcrawler stop` writes `state/STOP` and a control request. Workers finish the current
sub-step, save, and exit. `kill -9` is also safe (§6).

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

## 4. The crew: six agents, each on a real Omega construct

| Agent | Job | Omega construct | Model? |
|---|---|---|---|
| **Watchman** | Decides tonight is due per workspace, watches repos and failed Actions, creates cases with fingerprint ids | `OmegaDurableTaskSchedule` + `omegaDurableTaskScheduleDueState` (epoch = due time, so a night runs once); `createWorkQueue().enqueue({ tenantId, idempotencyKey: caseId, priority })`; signed webhooks via `@omega/gateway` | No |
| **Reproducer** | Builds and runs tests 3× in Docker with no network; records exact failing output and flaky flags | Workflow `toolStep` whose sub-steps are journaled activities (`runOmegaDurableTaskEpoch`) running in Omega's `DockerSandbox` with `network: "none"`, `memory`, `cpus` | No |
| **Detective** | Classifies the failure, explains "Why" with log evidence, runs Night Bisect | `agentStep` with a read-only tool allowlist behind the default-deny authorizer; typed `Diagnosis` via structured output; each bisect probe is its own journaled activity | Yes |
| **Fixer** | Hands the diagnosis to **Tirion** in a git worktree for the case branch | `SubagentSupervisor` + `createShellSubagentProfile({ command: "tirion", args: [...headless flags] })` + `FileSubagentSessionStore` + `LocalSandbox({ inheritEnv: false, secretEnv: [model key, Vortex token], confineShell: "auto" })`. Tirion admitted first via `omega delegated-work code-worker-admit` | Tirion |
| **Verifier** | Re-checks the diff with the guard, runs build + tests 3×, reads Tirion's Vortex result, waits for the SonarQube Cloud PR gate, runs the Future AGI eval, decides promotion | Journaled activities; `createOmegaEvidenceProofReceipt` + `createPromotionLedger` + `decidePromotion` (the kernel refuses self-graded evidence: Tirion can't certify its own fix) | Eval judge |
| **Courier** | The only agent with GitHub write tools (4 of them), always check-before-act; writes the morning report | `agentStep` for wording; side effects as journaled activities; tools behind the authorizer and the audit ledger | Yes (wording) |

Handoffs are typed with Zod (`src/schemas/`): `Case → ReproResult → Diagnosis → ChangeSet → Verdict →
Delivery`. Each output is saved (checkpoint) before the next agent starts, and Omega's trace shows each
agent id, so the Future AGI trace view reads like the crew roster.

---

## 5. The case pipeline (one Omega workflow per case)

```mermaid
flowchart LR
  T["1 Trigger<br/>fingerprint, seen-before,<br/>budget check"] --> R["2 Reproduce<br/>Docker, no net, 3 runs"]
  R -->|did not reproduce| D
  R --> I["3 Investigate<br/>classify + why + evidence"]
  I -->|last green known| B["Night Bisect<br/>1 activity per probe"]
  B --> C
  I -->|no baseline| C["4 Change<br/>Tirion in worktree"]
  I -->|report-only class:<br/>flaky, major, infra, too big| D
  C --> V["5 Verify<br/>guard, tests x3, Vortex,<br/>draft PR, Sonar gate, eval"]
  V -->|fail, 1st time: feedback| C
  V --> D["6 Deliver<br/>promote or park,<br/>report entry"]
```

Stage results use the statuses `pending`, `running`, `done`, `needs_person`, `failed` and `skipped`
("not needed for this case"). Edges with conditions are workflow `edges`, so a skipped stage is a
recorded decision, not a missing record.

**Why a workflow plus journals, not one or the other.** A workflow checkpoint is saved after each
superstep, which gives stage-level resume and the "stage 5 of 6" message. But the step that was
running at the crash runs again. So every side effect *inside* a stage is a journaled activity with an
idempotency key: when Verify runs again, its finished test runs, push and PR open are replayed from the
journal in milliseconds, and only the unfinished sub-step really runs.

**Inside Verify (order matters).** Local gates run first, so nothing reaches GitHub that we already
know is bad:
1. Guard re-checks the diff (test files untouched, ≤ 200 lines, no forbidden paths, branch prefix).
2. Build + tests 3× in Docker.
3. Tirion's own SonarQube result: `vortex.analysis.scope == "task_changes"` and `change_status == "clean"` (if Vortex is available, open question Q1).
4. Push a new commit to `nightcrawler/<caseId>` (never force-push; a retry adds a commit).
5. Open a **draft** PR targeting `night-integration` (check-before-act on head branch).
6. Wait for SonarQube Cloud's PR analysis of that head SHA (`api/ce/activity`), then read
   `api/qualitygates/project_status?pullRequest=`.
7. Future AGI eval: does it fix the root cause, is it minimal, does it weaken any test.
8. Build an Omega proof receipt from 1 to 7 and ask `decidePromotion`.

**Retry once.** If 2, 3, 6 or 7 fail, the failing evidence (test output, Sonar issues, eval reason) goes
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
  W->>CP: after Trigger, Reproduce, Investigate, Change
  W->>JR: Verify: tests x3 succeeded, push succeeded
  W->>JR: open draft PR: started
  W->>GH: POST pull request
  J->>S: kill -9 (whole process group)
  Note over W,GH: PR exists on GitHub, journal still says started
  J->>S: nightcrawler start
  S->>Q: expireLeases for this host's dead worker ids
  W->>Q: lease case 3f9a2c1d again
  W->>CP: load: completed 4 stages, next = verify
  W->>JR: replay: tests x3, push = succeeded (skipped)
  W->>GH: check-before-act: PR with head nightcrawler/3f9a2c1d? yes
  W->>JR: open draft PR: succeeded (reused #31)
  W-->>J: "Resumed case 3f9a2c1d at Verify (stage 5 of 6). Skipped 4 finished stages and 5 finished steps."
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
  G2 --> G3["Gate 3: Tirion Vortex<br/>SonarQube in the agent loop"]
  G3 --> P["push + draft PR"]
  P --> G4["Gate 4: SonarQube Cloud<br/>PR quality gate"]
  G4 --> G5["Gate 5: Future AGI eval<br/>root cause, minimal, tests intact"]
  G5 --> PR["Omega proof receipt +<br/>decidePromotion"]
  PR -->|promote| M["merge into night-integration<br/>PR marked ready for a human"]
  PR -->|refuse| N["stays draft, Needs you"]
```

- Every code change goes through Tirion. No agent has a file-edit tool of its own.
- Nothing merges anywhere until SonarQube passes it (gate 4), and nothing is even pushed until Tirion's
  own SonarQube analysis is clean (gate 3).
- SonarQube results also *drive* work: when a repo is green, Watchman turns open SonarQube issues into
  `sonar_issue` cases (the "Better" tier), and the crew repo's own Sonar issues are fixed in visible
  commits with the rule key in the message.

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
- GitHub write actions that exist: `openDraftPR`, `openIssue`, `comment`, `addLabel`, plus one guarded
  `mergeIntoNightIntegration`. Merge to main, approve, force-push and branch deletion have **no code path**.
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
| Secrets | Stored per workspace, encrypted at rest (AES-256-GCM with a host master key from env); given only to the one process that needs them; Tirion gets only its model key and Vortex token through `secretEnv` |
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
```

Every JSONL line: `{ ts, ws, night, caseId, agent, stage, step, event, detail, costUsd, idempotentSkip, resumed }`.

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
| 25 | Tirion + SonarQube | Tirion writes the project (on video) **and** is the Fixer; Vortex gate in the loop; Cloud PR gate; Sonar issues as work; crew repo gate green with Sonar fixes in history (`fix(<rule>): …`) | Commit history, SonarQube project link, `tirion-result.json` per case, PR gate badge |
| 25 | Omega | Six agents on workflow, journaled epochs, fair queue, schedule, subagent supervisor, authorizers, audit ledger, spend ledger, proof receipts, native Future AGI tracing | `runs/*.jsonl` 6 h+, checkpoint files, journal, audit ledger verify, Future AGI trace link |
| 20 | Work together | Best tier: every change through Tirion; push only after Vortex clean; merge only after Cloud gate + receipt | Proof receipt on each PR, promotion ledger |
| 20 | Real team would run it | Guards in code with tests, no merge-to-main code path, budgets, honest report, multi-tenant fairness and isolation | Guard tests, `plug-test` output, morning report |
| 10 | Demo | Scenes labelled by criterion; real `kill -9` | Video |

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
