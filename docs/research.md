# Research notes: what is true about the tools (verified 2026-12-18)

Everything here was checked against a primary source on 2026-12-18. Where something could not
be verified it says **UNVERIFIED** and is listed in [Open questions](#open-questions). Read this
before you trust any API name in `SPEC.md`.

- Omega: read from a clone of `github.com/future-agi/omega` at commit `2ea32f6` (v1.5.0, 2026-12-18).
- Tirion: read from `tirioncode.com/docs` and `tirioncode.com/reference`.
- SonarQube Cloud: `docs.sonarsource.com` plus live calls to the public `sonarcloud.io/api`.
- Future AGI: `docs.futureagi.com` and npm.
- Hackathon: all five `wemakedevs.org/hackathons/nightshift` pages.

---

## 1. Hackathon facts that change the design

| Fact | Source | Design consequence |
|---|---|---|
| Repo must be public **with an open-source license**, README, no secrets | Rules | Ship `LICENSE` (Apache-2.0, same as Omega) from day 1 |
| Main must pass **the event's** SonarQube quality gate; **you can't change or weaken it** | Rules | Never edit the gate or exclusions to get green. Fix the code |
| Code, agents **and the SonarQube project** must be created during the hackathon (Dec 17–23) | Rules | Create both Sonar projects now, not reused ones |
| 6-hour run must be **6 hours in a row**, untouched; answering an agent counts as touching | FAQ | Agents never block. Everything that needs a person goes to "Needs you" |
| **Faked logs, staged demos or recycled projects = disqualification** | Rules | Breaks in the target fork must be real commits, disclosed in the README. The kill in the demo is a real `kill -9` |
| Tirion must be the main build tool; list other tools in README | FAQ | Claude Code writes docs and plans only. Tirion writes the source code, on camera |
| Team of up to 4; every member registers | FAQ | Split work by folder (see SPEC §19) |
| Judges run pull-the-plug themselves for top finalists | FAQ | One command: `npm run plug-test` |
| Winners announced early January 2027 | Schedule | — |
| Prize pool: $1,000 Tirion, $1,500 both tools, $1,000 Omega; bonuses: AirPods (morning report), Keychron (social post), HomeView draw (star Omega) | Overview | Each team can win only one cash prize, plus either bonus |

**Good / Better / Best**, as the organisers define it:
- Good: built with Tirion, runs on Omega.
- Better: Omega agents read SonarQube results (failed checks, open issues) and act on them.
- Best: Omega agents hand **every** code change to Tirion, and **nothing merges until SonarQube passes it**.

---

## 2. Omega (Future AGI): verified API names

**Packages.** Install `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`
(all `1.5.0` on npm) and the CLI `@future-agi/omega`. Inside the Omega repo the same code is named
`@omega/core` etc. Those names are **workspace-only**, and the public npm `@omega` scope belongs to
an unrelated third party. Cookbook files import `@omega/core`; in our code write
`@future-agi/omega-core`. Node `>=22.18` (we have v26.3.0).

Each row below was checked against `packages/core/src` and a cookbook recipe or docs page.

| Need in NightCrawler | Omega API (import from `@future-agi/omega-core`) | Where it is proven |
|---|---|---|
| Stage graph that resumes mid-graph after `SIGKILL` | `defineWorkflow`, `toolStep`, `agentStep`, `inputStep`, `outputStep`, `AgentWorkflowRunner` (`.run`, `.resume(workflow, {input}, {checkpoint})`), `onEvent` saver for `workflow.checkpointed` | Recipe 39, `docs/.../how-to/workflows/resume-after-a-crash.md` |
| Side effects that never repeat (push, PR, comment, merge, bisect probe) | `runOmegaDurableTaskEpoch`, `replayOmegaDurableTaskEpoch`, `planOmegaDurableTaskRecovery`, `compensateOmegaDurableTaskEpoch`, `SqliteOmegaDurableTaskJournalStore.open(path)`, `FileOmegaDurableTaskJournalStore`. Steps are `stepKind: "activity"` (journaled, replayed) or `"compute"` (re-run); each handler gets an `idempotencyKey`; the key hashes task + epoch + step + **`tenancy`** | Recipe 42, `how-to/workflows/make-side-effects-idempotent.md` |
| Multi-tenant fair case queue | `createWorkQueue({ eventStore \| filePath, tenantWeights, leaseVisibilityMs })`, `createWorkQueueSqliteEventStore`; `enqueue({ tenantId, idempotencyKey, kind, priority, payload })`, `lease(workerId, { tenantId?, kind? })`, `renewLease`, `complete`, `fail(..., { retryInMs })`, `expireLeases`, `listDead`. Lease rule: priority, then the tenant with the fewest leases for its weight, then oldest. Per-tenant dedup on `idempotencyKey`. A **Postgres** event store also exists (`process-queue/postgres-store.ts`) | Recipe 43, `how-to/workflows/share-a-queue-fairly.md` |
| Nightly schedule, once per night even if cron fires twice | `OmegaDurableTaskSchedule` (`scheduleId`, `taskId`, `cadence: daily`, `lastRunAt`), `omegaDurableTaskScheduleDueState(schedule, now)` (pure function), `runDueOmegaDurableTaskSchedules`, `DurableRunDueTaskScheduler`. The epoch id is the **due time**, so repeated firings name the same night | Recipe 41, `how-to/workflows/schedule-a-nightly-agent.md` |
| Agent runs recorded and claimed by workers | `DurableRunController`, `DurableRunWorker`, `SqliteDurableRunStore.open()`, `FileDurableRunStore`, lease store with fencing tokens and heartbeats | `orchestration/durable-runs.md`, recipe 40 |
| Tirion as a supervised worker | `createShellSubagentProfile({ id, command, args, env, timeoutMs })`, `SubagentSupervisor({ store })`, `.start({ task, profile, sandbox })`, `.wait(id)` (resolves `succeeded \| failed \| timed_out \| cancelled`), `.cancel`, `FileSubagentSessionStore`, `LocalSandbox({ mode: "local", root, inheritEnv: false, secretEnv: [...], confineShell: "auto", extraWritablePaths })`, `compareSubagentSessionReplays` | Recipe 52, `how-to/multi-agent/supervise-cli-coding-agents.md` |
| Admit Tirion on a trial task before it gets real work | `omega delegated-work code-worker-admit` (seven gates), `omega delegated-work run --capture-patch`, review/merge/rest records (`@omega/code-worker-adapter`, **experimental**) | Recipe 53, `integrations/tools/code-workers.md` |
| Sandbox with no network for builds and tests | `DockerSandbox` (policy has `network: "none" \| "full"`, `memory`, `cpus`; `"egress"` is refused) | `packages/core/src/sandbox.ts:1955` |
| Guard layer on every tool call, deny by default | `composePreActionAuthorizers`, `createDefaultDenyPreActionAuthorizer` | Recipe 14, `how-to/tools/deny-tools-by-default.md` |
| Tamper-evident audit of every allow and deny | `createSyscallTable`, `capabilitySet`, `FileOmegaAuditLogStore`, `hashAuditEntry` (HMAC-chained ledger), `omega audit` | Recipe 19 |
| Dollar budget per run, one ledger shared by many runs | `createSpendBudgetLedger`, `createSpendBudgetedModelProvider`, `spendBudget: { maxRunUsd }`, `OmegaSpendBudgetExceededError` | Recipe 09 |
| "Nothing merges without evidence the fixer did not grade itself" | `createOmegaEvidenceProofReceipt`, `createGroundTruthReceipt`, `createPromotionLedger`, `decidePromotion`, `decideRollback` (hash-chained ledger; kernel refuses self-graded evidence) | Recipe 59 |
| Fixed-order crew / team | `defineCrew({ app, tasks })` (tasks with `context`, `guardrail`, `asyncExecution`), `defineTeam`, `agent()`, `createOmega` | `orchestration/crew.md`, recipe 46 |
| Typed JSON from a model (Detective's Diagnosis) | `app.runJson` | Recipe 07 |
| Traces in Future AGI with no code | Set `FI_API_KEY` + `FI_SECRET_KEY` and Omega attaches a Future AGI sink to every `runAgent` / `createOmega` / CLI run. `OMEGA_FI_CAPTURE_CONTENT=true` adds prompts and answers (redacted). `FI_PROJECT_NAME` names the project. `FutureAgiTraceExporter` exports one run | `integrations/observability/futureagi.md` |
| Generic OTLP traces | `OTEL_EXPORTER_OTLP_ENDPOINT`, `resolveOtelEgressFromEnv`, `CompositeTraceSink` | Recipe 57 |
| Replay a run without calling a model | `createTrajectDB()` (hash-chained trajectories, counterfactual replay) and `@future-agi/omega-core/testing` (`scriptedModel`, `liveOrScripted`) | Recipe 80; every cookbook test |
| Several hosts serving tenants | Tenant leases in a shared SQLite file with fencing tokens | Recipe 73, `deploy/multinode.md` |
| Signed GitHub webhooks | `@omega/gateway`: HMAC-checked, allowlisted, deduplicated endpoint | Recipe 62 |

**Limits to design around (from the docs):**
1. A workflow checkpoint is taken **between supersteps**. The step that was running when the process
   died runs again on resume, so every external call needs an idempotency key or a journal entry.
2. Steps in the same superstep are checkpointed together. Don't fan out side effects inside one superstep.
3. We own checkpoint storage. A saver that skips a checkpoint loses it, and a saver that throws fails the run.
   Write to a temp file, then rename.
4. `omega workflow run` (CLI) saves only when the run returns. Use our own saver from code.
5. Without a durable tool journal, Omega prints `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`. Expected; our
   journaled epochs inside each tool step are the journal.
6. Checkpoints and journals are plain text, so never put secrets in step inputs or outputs.
7. An agent step with no `tools` key is offered **every** tool in the registry. Always set `tools: []`
   or an explicit list.
8. A durable run resumes after its latest saved tool turn, not at a graph step. That is why the case
   pipeline is a workflow and not one long durable run.

Omega also ships an official agent skill, `skills/omega-core`, and a docs MCP server
(`scripts/docs/mcp/server.mjs`, tools `search_docs`, `get_page`, `get_options`, `get_symbol`).
We vendor the skill (see `.claude/skills/omega-core`).

---

## 3. Tirion (Sonar): verified headless contract

Install: `curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh`.
It is not installed on this machine yet.

**Headless call the Fixer uses:**

```bash
tirion -C "$WORKTREE" --prompt - \
  --format result-json --result-file "$CASE_DIR/tirion-result.json" \
  --access workspace --prompt-permission-mode fail-on-ask \
  --shell-sandbox required --allow-network=deny \
  --timeout 900 --max-model-requests 40 \
  --deny-tool 'Bash(git push *)' \
  --extra-instructions "$(cat "$CASE_DIR/guard-rules.md")" \
  --ephemeral < "$CASE_DIR/task.md"
```

| Fact | Detail |
|---|---|
| Prompt | `-p/--prompt <text>`. `--prompt -` reads stdin, which is how Omega's subagent supervisor passes the task. Repeat `-p` for several turns. `--prompt @file` attaches a file |
| Working dir | `-C DIR` / `--cd DIR` |
| Output | `--format text\|jsonl\|result-json`. `result-json` fields: `final_text`, `outcome.status`, `exit_classification` (`success`, `incomplete`, `failure`, `permission_fail`, `structured_output_invalid`, `budget_cap`, `connection_lost`, `cancelled`), `session_id`, `usage.turn`, `usage.session` (cost), `structured_output`, **`vortex`** |
| Structured answer | `--output-schema <JSON\|@FILE>` and `--output-schema-retries N`: Tirion returns a ChangeSet summary we validate with Zod |
| Exit codes | `0` ok, `1` failed or stopped short, `2` bad command, `3` unknown name, `75` provider connection lost (safe to rerun), `130` SIGINT, `143` SIGTERM or `--timeout` |
| Unattended permissions | `--access workspace` runs reads, edits, shell, git, builds and tests in the workspace without asking. `--prompt-permission-mode fail-on-ask` refuses anything that would ask. Pre-answer rules via `[permissions] allow/ask/deny` in settings, e.g. `deny = ["Bash(git push *)"]`. Set `--access` explicitly: the first-run default can differ |
| Model | No general `--model` flag. Use `--build-provider-profile`, `--build-base-model` or settings `[roles]` / `[model_profiles.*]`. Keys come from env through a provider profile (`authentication = { primary = { source = "environment", name = "TIRION_OPENAI_KEY" } }`). `TIRION_SETTINGS_PATH` points a worker at its own settings file |
| Project instructions | `AGENTS.md` at repo root and in subfolders (deepest wins). Falls back to `CLAUDE.md` by default. Budget 32 KB. `TIRION.md` and `.tirion/` are **not** a thing |
| Skills | `SKILL.md` folders; `tirion skills list\|show\|validate\|paths\|install\|create`. Discovery paths are **UNVERIFIED**: run `tirion skills paths` |
| **SonarQube inside Tirion ("Vortex")** | `tirion vortex setup --cloud eu --organization <org> --project <key>` (token on stdin). Headless env: `TIRION_VORTEX_TOKEN`, `TIRION_VORTEX_CLOUD`, `TIRION_VORTEX_ORGANIZATION`, `TIRION_VORTEX_PROJECT`. Tools: `vortex_get_guidelines` (before edits), `vortex_analyze_changes` (before completion, after repairs), `vortex_check_dependency`, `vortex_get_rule`, `vortex_get_intended_architecture`. Gate on `.vortex.analysis.scope == "task_changes" and .change_status == "clean"`. **Vortex needs a SonarQube Cloud org with it enabled (UNVERIFIED on the free plan)** |
| macOS caveat | A workspace under `/tmp` or `/var` opens at its `/private/...` path. Name files relative to the workspace or `fail-on-ask` ends the run with `permission_fail` |
| Cost | `usage.session` in `result-json`; `tirion savings --json`. Omega's spend ledger does not see this spend, so the Fixer records it in our ledger |
| Data | Telemetry on by default (counts only); session traces off until approved. SonarQube receives full contents of analysed files |

---

## 4. SonarQube Cloud

- Auth: `Authorization: Bearer <token>`. Host `https://sonarcloud.io` (EU). Some APIs return HTTP 429
  with no documented limit, so back off for minutes, not seconds.
- `GET /api/issues/search` works anonymously on public projects (checked live). Params we use:
  `componentKeys`, `pullRequest` or `branch`, `resolved=false`, `impactSeverities` or `severities`,
  `types`, `rules`, `ps` (max 500), `p`.
- `GET /api/qualitygates/project_status?projectKey=…&pullRequest=…` (or `branch=`). Checked live
  that it exists. The response shape is **UNVERIFIED** until we call it on our own project.
- `GET /api/ce/activity?component=…` needs a token (404 anonymously). Use it to wait for the analysis
  of a PR's head commit before reading the gate.
- `GET /api/measures/component?component=…&metricKeys=…` (documented).
- **PR analysis** on the target fork: GitHub Action `SonarSource/sonarqube-scan-action@v7`,
  `actions/checkout` with `fetch-depth: 0`, on `pull_request: [opened, synchronize, reopened]`.
  Maven reads settings from `pom.xml`. `sonar.qualitygate.wait=true` makes the scan step fail with
  the gate. Only new-code conditions apply to a PR. Analysis time is not documented, so measure it on Day 1.
- **SonarQube CLI** (`sonar`): `sonar analyze` (local changes, `--base <ref>`, `--format json`),
  `sonar list issues --pull-request <n> --format json`, `sonar qg status`, `sonar api <method> <endpoint>`.
  Env: `SONARQUBE_CLI_TOKEN`, `SONARQUBE_CLI_SERVER`, `SONARQUBE_CLI_ORG`. Install command **UNVERIFIED**.
- **SonarQube MCP server**: exists (Cloud-hosted subset, or local). Env vars and tool list **UNVERIFIED**.

---

## 5. Future AGI (beyond Omega)

- **Tracing is already in Omega** (see §2), so we don't need traceAI. Optional extra: `@traceai/fi-core@1.4.2`
  `register({ projectName, projectType: ProjectType.OBSERVE })` for spans around our own non-Omega code.
- **Evaluation** (Verifier's second opinion): current TS package `@future-agi/agent-learning-kit@0.4.1`
  (`LocalEvaluator` from `@future-agi/agent-learning-kit/local` runs local metrics offline). The older
  `@future-agi/ai-evaluation@0.2.0` exposes `evaluate('<Eval Name>', inputs)` and `Evaluator({ fiApiKey, fiSecretKey })`
  for hosted "Turing" evals. LLM-as-judge with a custom rubric is documented for Python (`engine="llm"`);
  the TS equivalent is **UNVERIFIED**. Env: `FI_API_KEY`, `FI_SECRET_KEY`, `FI_BASE_URL`. Don't install
  `agent-learning-kit` and `ai-evaluation` in the same environment.

---

## 6. How past winners and strong entries stood out (applied to us)

1. A real ops chore with a measurable result: CI breakage overnight.
2. Evidence over claims: every fix carries a proof receipt (tests ×3, Tirion Vortex, Sonar PR gate,
   eval) that a reviewer can open.
3. Break it live: a real `kill -9` button in the UI and a one-command `plug-test` that counts duplicate
   side effects (it must print `0 duplicates`).
4. Honesty: the morning report leads with what went wrong.
5. Named roles with a quality gate: six agents, each with its own Omega construct, and SonarQube as the gate.
6. Use the sponsors' **deep** features, not just the hello-world: Tirion's Vortex and headless JSON
   contract; Omega's journaled epochs, fair queue, authorizers, audit ledger, proof receipts and Future AGI tracing.

---

## Open questions

Settle these on Day 1. Each is small, and each has a fallback.

| # | Question | How to settle | Fallback |
|---|---|---|---|
| Q1 | Is Tirion Vortex available on a free SonarQube Cloud org? | `tirion vortex setup …` then `tirion vortex status` | Gate on SonarQube Cloud PR gate only, and say so honestly in the README |
| Q2 | Where does Tirion discover skills? | `tirion skills paths` | `tirion skills install .claude/skills/<name>` |
| Q3 | `qualitygates/project_status` response for a PR | Call it on the target fork's first PR | Parse `sonar qg status --format json` |
| Q4 | SonarQube Cloud PR analysis time for petclinic | Time the first PR | Raise the Verify wait budget, poll `ce/activity` with backoff |
| Q5 | Can the work queue's lease visibility be short enough with `renewLease` heartbeats that a restarted host resumes within seconds? | Spike in M1: kill a worker, restart with the same `workerId`, call `expireLeases` for that host's leases | On startup, the host supervisor expires leases held by its own dead worker ids (stable ids per host) |
| Q6 | Does `runDueOmegaDurableTaskSchedules` accept a custom queue port, so a due night enqueues into the work queue? | Read `OmegaDurableTaskDueRunQueuePort` | Call `omegaDurableTaskScheduleDueState` ourselves and enqueue with `scheduleRunKey` as the idempotency key |
| Q7 | Future AGI eval from TypeScript with a custom rubric | Try `agent-learning-kit` | Run the Python `agent-learning-kit` as a subprocess, or use Omega's own judges (recipe 55) |
| Q8 | Which old petclinic commit gives real breaks under 200 lines? | Try 3 commits on Day 1 | Seed real, disclosed breaking commits in our fork |
