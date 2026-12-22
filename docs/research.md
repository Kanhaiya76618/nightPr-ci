# Research notes: what is true about the tools (verified 2026-12-18, extended 2026-12-19; research report checked in §8)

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
| Audit entries for guard decisions (M2) | `authorizeOmegaOperation(principal, { action, resource, resourceId }, { roles: [], defaultDecision }, { metadata })` builds the `OmegaOperationAuthorization` that `FileOmegaAuditLogStore.record()` takes; `new FileOmegaAuditLogStore(file, key)` with a key writes `alg: "hmac-sha256"` entries and `verifyChain()` returns `{ ok, length }` | Checked in installed 1.5.0 `operation-authorization.d.ts`, `audit-log-store.d.ts` and a spike (2026-12-19) |
| Pre-action authorizer scope (M2) | `OmegaRuntime({ preActionAuthorizer })` is consulted for **agent** tool calls (context carries `agent.id` and `workspaceId`), not for workflow `toolStep` nodes. `composePreActionAuthorizers` denies if any part denies; a part that throws rejects the whole call, so ours catches and denies | Spike against 1.5.0 (2026-12-19) |
| Workflow edge conditions (M2) | `condition.path` is read from `{ output: <source step output> }`; for a `toolStep` the tool result is under `content`, so `output.content.verdict` | `workflow-scheduling.js` `evaluateCondition` + spike |
| Subagent session store key (M2) | `FileSubagentSessionStore` encrypts its file with a key under `OMEGA_HOME` (or `OMEGA_STORE_KEY`); `LocalSandbox({ inheritEnv: false, secretEnv })` passes only the named variables plus `PATH`, `HOME` and temp dirs; `confineShell: "auto"` uses macOS `sandbox-exec`, which can't nest inside another sandbox | Spike against 1.5.0 (2026-12-19) |
| Proof receipt and promotion (M3) | `createGroundTruthReceipt({ subject, verifier: { id, kind, trustTier, independent }, checks })` (from `@future-agi/omega-memory`, re-exported by core) feeds `decidePromotion({ subject, producer, receipts })`. A producer id equal to the verifier id is rejected (`self_authored_grader`); a check with status `skipped` makes the receipt `oracle_insufficient` and the decision `needs_human`, so skipped gates stay in the evidence receipt but not the ground-truth one. `createPromotionLedger(nowIso, { filePath })` hash-chains decisions | 1.5.0 `.d.ts` files and spikes (2026-12-19) |
| Memory write gate (M3) | `createMemoryWriteGate().screen({ scope: createMemoryScopeRef({ id, scope: "workspace", workspaceId }), content: { text } })`; with a plain string as content nothing is screened. A GitHub token shape is `blocked` (`secret.github-token`). A tenant-scoped store refuses a write for another workspace | Spike against 1.5.0 |
| Prompt-injection screen (M2) | `screenBrowserContent(text)` returns findings with `class` in `instruction_override`, `imperative_to_agent`, `credential_prompt`, `exfiltration` | `harness-os/agent-browser/content-screen.d.ts` |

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
We vendor the skill (see `.agents/skills/omega-core`).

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
| Structured answer | `--output-schema <JSON\|@FILE>` and `--output-schema-retries N`: Tirion returns a ChangeSet summary we validate with Zod. **Not used (v3.1):** local models refuse it on turns that offer tools (§8) |
| Exit codes | `0` ok, `1` failed or stopped short, `2` bad command, `3` unknown name, `75` provider connection lost (safe to rerun), `130` SIGINT, `143` SIGTERM or `--timeout` |
| Unattended permissions | `--access workspace` runs reads, edits, shell, git, builds and tests in the workspace without asking. `--prompt-permission-mode fail-on-ask` refuses anything that would ask. Pre-answer rules via `[permissions] allow/ask/deny` in settings, e.g. `deny = ["Bash(git push *)"]`. Set `--access` explicitly: the first-run default can differ |
| Model | No general `--model` flag. Use `--build-provider-profile`, `--build-base-model` or settings `[roles]` / `[model_profiles.*]`. Keys come from env through a provider profile (`authentication = { primary = { source = "environment", name = "TIRION_OPENAI_KEY" } }`). `TIRION_SETTINGS_PATH` points a worker at its own settings file |
| Project instructions | `AGENTS.md` at repo root and in subfolders (deepest wins). Falls back to `CLAUDE.md` by default. Budget 32 KB. `TIRION.md` and `.tirion/` are **not** a thing |
| Skills | `SKILL.md` folders; `tirion skills list\|show\|validate\|paths\|install\|create`. Discovery: `.tirion/skills/` or `.agents/skills/` from the workspace up to the git root, `$TIRION_HOME/user/skills/`, `[skills] extra_folders`; not `.claude/skills/` (§8) |
| **SonarQube inside Tirion ("Vortex")** | `tirion vortex setup --cloud eu --organization <org> --project <key>` (token on stdin). Headless env: `TIRION_VORTEX_TOKEN`, `TIRION_VORTEX_CLOUD`, `TIRION_VORTEX_ORGANIZATION`, `TIRION_VORTEX_PROJECT`. Tools: `vortex_get_guidelines` (before edits), `vortex_analyze_changes` (before completion, after repairs), `vortex_check_dependency`, `vortex_get_rule`, `vortex_get_intended_architecture`. Gate on `.vortex.analysis.scope == "task_changes" and .change_status == "clean"`. **Vortex is a paid add-on (Enterprise or annual Team plan), not on Free or OSS. We don't depend on it (§8)** |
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
2. Evidence over claims: every fix carries a proof receipt (tests ×3, the Sonar check, Sonar PR gate,
   eval) that a reviewer can open.
3. Break it live: a real `kill -9` button in the UI and a one-command `plug-test` that counts duplicate
   side effects (it must print `0 duplicates`).
4. Honesty: the morning report leads with what went wrong.
5. Named roles with a quality gate: ten agents, each with its own Omega construct, and SonarQube as the gate.
6. Use the sponsors' **deep** features, not just the hello-world: Tirion's headless JSON
   contract and MCP support; Omega's journaled epochs, fair queue, authorizers, audit ledger, proof receipts and Future AGI tracing, memory and browser sessions.
7. Show the work: narrated steps with sources and a live Chromium view, plus proof-first bug reports
   that teams can trust (false positives are why teams switch bots off).

---

## 7. Bug hunt, browser and supply-chain facts (verified 2026-12-19)

### 7.1 Omega: memory, browser and worker packages

| Name | Where checked | What it gives us |
|---|---|---|
| `@future-agi/omega-browser-tools-provider` **1.5.0** | `npm view`; `docs/public-docs/integrations/tools/browser.md` | Playwright-backed browser tools. **Experimental surface**: may change in a minor release, so pin the version. `createGovernedBrowserAgent` (tools `browser_open`, `browser_snapshot`, `browser_click`, `browser_type`); `allowedOrigins` is an exact-origin boundary that stops navigations, redirects, subresources, fetches, popups and form posts to other origins; Chromium tested in CI; `cdpEndpoint` drives an already-running Chromium |
| `createDrivingBrowserSessionProvider` | `packages/browser-tools-provider/src/driving-session-provider.ts:39` | A real Chromium behind Omega's browser-session contract |
| `createRecordingBrowserSessionProvider`, `createAgentBrowserJsonlStateStore`, `runBrowserSessionConformance` | Exported from core; example `examples/docs/gaps/gap-work/browser/recording.ts`; `browser-sessions.md` | Every navigation, action, read and screenshot as a numbered event in an append-only JSONL file; sessions survive a restart; a receipt on close; with no approver, every risky step is refused |
| `screenBrowserContent(text)` → `BrowserContentFinding[]` | `packages/core/src/harness-os/agent-browser/content-screen.ts:152`, re-exported from the core index | Deterministic flags for instructions hidden in text. We reuse it on PR text, commit messages and changed comments |
| Memory: `FileMemoryStore`, `createMemoryRecord`, `createMemoryScopeRef`, `createTenantScopedMemoryStore`, `filterMemoryRecordsForScopeIdentity`, `createExplainableMemoryStore`, `createProvenanceStampingMemoryStore`, `formatMemoryRecallExplanation`, `recordOperationalLesson`, `createBitemporalEnvelope`, `createMemoryPromotionQueue`, `createManagedMemoryService`, `createMemoryWriteGate` | `packages/memory/src/**` (each export found); recipes 22, 25, 29, 32, 33 | `new FileMemoryStore(filePath, options?)`. Scopes: `global`, `org`, `workspace`, `agent`, `user`, `session`; identity fields `ownerId`, `orgId`, `workspaceId`, `agentId`. `createTenantScopedMemoryStore(store, identity)` (`memory-tenant-scoped-store.ts:193`) is a fail-closed view for one identity. Records: `createMemoryRecord({ scope, workspaceId, content, importance, tags, metadata })`; `store.put(record, { actor })`; `store.search({ text, scopes, limit })`; recall skips records whose `metadata.expiresAt` has passed. Provenance `source` is an enum (`runtime`, `learning`, `tool`, `conversation`, `user`, `unified-mind`, `import`, `society`, `unknown`). The write gate refuses **configured** secret patterns; unrecognised credentials can pass, so we also scrub before writing |
| `@future-agi/omega-code-worker-adapter` **1.5.0** | `npm view`; `packages/code-worker-adapter/README.md` | `createOmegaCodeWorkerAdapterManifest`, `createOmegaCodeWorkerAdapterSubagentProfile`, `createOmegaCodeWorkerLanePolicy`: the manifest and profile that `omega delegated-work code-worker-admit` checks for an outside coding CLI (Tirion for us). Admission is evidence, not a sandbox |
| `@future-agi/omega-gateway` **1.5.0** | `npm view` | Published; signed webhooks (recipe 62) |

All of the above import from `@future-agi/omega-*` in our code; the docs and examples write `@omega/*`.

### 7.2 Playwright (Witness and the live view)

- `page.screencast.start({ path, onFrame, size, quality })` and `page.screencast.stop()`, added in
  **v1.59**. `onFrame` receives `{ data, timestamp, viewportWidth, viewportHeight }` where `data` is a
  JPEG `Buffer`; `size` is a maximum (aspect ratio kept); `quality` is 0–100; `path` saves a `.webm`
  (VP9, any browser) or `.mp4` (AV1, Chromium only) on `stop()`; `fps` (v1.64) applies only with `path`,
  default 25. Also `showActions`, `showOverlay`, `showChapter`. Latest version listed: **1.66**.
  Source: [class Screencast](https://playwright.dev/docs/api/class-screencast), [release notes](https://playwright.dev/docs/release-notes).
- Raw CDP alternative on Chromium: `context.newCDPSession(page)` then `Page.startScreencast`.
- Official Docker image: `mcr.microsoft.com/playwright:v1.65.1-noble` exists (registry checked, §8). We pin 1.65.1.

### 7.3 OSV.dev (checked with live calls)

- `POST https://api.osv.dev/v1/querybatch` with
  `{"queries":[{"package":{"ecosystem":"Maven","name":"org.apache.logging.log4j:log4j-core"},"version":"2.14.1"}]}`
  returned `{"results":[{"vulns":[{"id":"GHSA-…","modified":"…"}, …]}]}`: results in input order, ids
  only. Details come from `GET /v1/vulns/{id}`. Maven names are `groupId:artifactId`.
- `GET /v1/vulns/MAL-2025-2552` returned "Malicious code in io.github.leetcrunch:scribejava-core
  (Maven)": malicious packages have `MAL-` ids (OpenSSF malicious-packages), Maven included.
- OpenSSF says most malicious packages are classified within about 3 days, hence our 72 h cool-off for
  brand-new versions. Sources: [querybatch](https://google.github.io/osv.dev/post-v1-querybatch),
  [OpenSSF blog](https://openssf.org/?p=11003).

### 7.4 gitleaks v8

Subcommands `git`, `dir` and `stdin`; `--report-format json|csv|junit|sarif` (default json) and
`--report-path`; exit code 1 when leaks are found (`--exit-code` changes it). The flag for scanning only
a commit range under `git` is not confirmed (Q12). Source: [gitleaks README](https://github.com/gitleaks/gitleaks).

### 7.5 GitHub

- Commit `verification` object: `verified`, `reason`, `signature`, `payload`, `verified_at`. Reasons
  include `valid`, `unsigned`, `invalid`, `unverified_email`, `not_signing_key`, `malformed_signature`,
  `unknown_signature_type`, `gpgverify_error`, `gpgverify_unavailable`. Source:
  [Git commits API](https://docs.github.com/en/rest/git/commits), [Commits API](https://docs.github.com/en/rest/commits/commits).
- From GitHub's REST docs, **not re-checked this session** (check in M2): a commit's top-level `author`
  is `null` when its email isn't linked to a GitHub account; `POST /repos/{o}/{r}/pulls/{n}/reviews`
  takes `event` (`APPROVE`, `REQUEST_CHANGES` or `COMMENT`) and `comments[]` with `path`, `line`, `side`
  and `body` (we only ever send `COMMENT`); merged PRs are closed PRs with a non-null `merged_at`.

### 7.6 Supply-chain incidents

Summarised, with sources, in [`threat-model.md`](threat-model.md) §4: tj-actions (CVE-2025-30066),
Shai-Hulud, s1ngularity/Nx, imposter commits in fork networks, and commit identity spoofing.

---

## 8. Research report check (2026-12-19)

We commissioned a Gemini Deep Research report from [`research-brief-gemini.md`](research-brief-gemini.md)
(58 pages, 166 citations). Every claim that changes the design was re-checked against the primary source
on 2026-12-19. Sources: the official docs; the Omega source at commit `08f97121`; the npm registry;
the container registries; and petclinic's git history.

- **Checked:** we read the source ourselves.
- **Report:** taken from the report, which cites a primary source; we didn't re-check it.
- **Corrected:** the report was wrong.

| Topic | Finding | Status | Source |
|---|---|---|---|
| Sonar Vortex | Paid add-on: "separate subscription to your SonarQube Cloud Enterprise plan or annual Team plan". "Not available" on Free; trial only via sales. Tirion carries on without it ("your prompts go ahead without it") | Checked | docs.sonarsource.com/sonarqube-cloud/administering-sonarcloud/ai-features/sonar-vortex; …/managing-subscription/subscription-plans; tirioncode.com/docs/vortex/ |
| PR analysis plan | Free plan: PR analysis "only when the pull request is merged into the main branch". **OSS plan**: free, public repos only, unlimited PR analysis | Checked | …/analyzing-source-code/pull-request-analysis; subscription-plans |
| SonarQube MCP Server | Image `sonarsource/sonarqube-mcp` (stdio; `SONARQUBE_TOKEN` required, `SONARQUBE_ORG` optional). `analyze_code_snippet` analyses code locally (Java included), with no Vortex entitlement needed, but is marked deprecated. `run_advanced_code_analysis` needs Vortex. Write tools exist (`change_sonar_issue_status`, `change_security_hotspot_status`, `create_webhook`). Licence: Sonar Source-Available License v1.0.1, not OSI | Checked (the tool list is partly from a page summary) | github.com/SonarSource/sonarqube-mcp-server; docs.sonarsource.com/sonarqube-mcp-server/reference/tools.md, …/environment-variables.md |
| Tirion MCP | `[mcp.servers.<name>]` in settings, `tirion mcp add`. Headless: `--mcp-config <json\|@file>`; a required server that fails makes `--prompt` exit 1. Workspace access starts MCP calls at "ask", so `fail-on-ask` refuses them unless allowed (`--allow-tool`). A stdio server runs outside the shell sandbox | Checked | tirioncode.com/reference/extending/mcp/, /reference/automate/headless/ |
| Tirion skills | `.tirion/skills/` or `.agents/skills/`, searched from the workspace up to the git root, plus `$TIRION_HOME/user/skills/` and `[skills] extra_folders`. `.claude/skills/` isn't searched | Checked | /reference/extending/skill-discovery/ |
| Tirion instructions | `AGENTS.md` from the repo root down; per-folder fallback to `CLAUDE.md`; imports inside a fallback file are skipped | Checked | /reference/extending/instruction-files/ |
| `--output-schema` | "cannot honor a schema on a turn that offers tools" for local routes (Ollama, vLLM, llama.cpp, oMLX). One repair attempt by default (`--output-schema-retries`); failures land in `structured_output_error` | Checked | /reference/automate/headless-details/, /reference/models/local-and-offline/ |
| Tirion cost | `tirion sessions show <id> --json` → `cost.estimated_usd_micros`, token counts; local Ollama counted at $0. Exact `usage.session` keys in `result-json` not confirmed | Report | /reference/models/cost-and-usage/ |
| Omega queue lease | `DEFAULT_LEASE_VISIBILITY_MS = 30_000`. `lease()` sweeps expired leases and then picks only `queued` items, so a restarted worker with the same id waits until its old lease expires. `renewLease` extends it | Checked | `packages/core/src/harness-os/process-queue/queue.ts:56`, `:471` |
| Omega SQLite | The queue's SQLite store sets WAL with a 5 s default timeout; `sqlite.ts` sets WAL (journal store); the workflow store sets `busy_timeout = 5000` | Checked | `process-queue/sqlite-store.ts:81-86`, `sqlite.ts:2547`, `workflow-store.ts:389` |
| Omega syscall table | "When absent, no check runs": a `syscallTable` without `syscallPrincipal` checks nothing | Checked | `packages/core/src/runtime.ts:1987` |
| Omega authorizers | `composePreActionAuthorizers()` with no arguments allows everything; an authorizer that throws aborts the run | Report | cookbook 14 |
| `DockerSandbox` | Refuses rootless Docker (`SANDBOX_DOCKER_ROOTLESS_REASON`); network `none` or `full` only, no custom networks | Checked (rootless) / Report (networks) | `packages/core/src/sandbox-network-fix.ts:29`; sandbox-options.md |
| Memory stores | `SqliteMemoryStore` (core), `SqliteVectorMemoryStore` (memory backends, WAL) and `FileMemoryStore` all exist. Per the report, `FileMemoryStore` locks across processes and suits low contention | Checked (exist) / Report (locking) | `sqlite.ts:242`, `memory/src/backends/memory-sqlite-vector.ts:151`, `memory/src/stores/memory.ts:4041` |
| Omega browser package | Published `@future-agi/omega-browser-tools-provider@1.5.0` depends on `playwright` **1.65.1** exactly. The report said 1.60.0 (read from a lockfile) | **Corrected** | `npm view …` and `packages/browser-tools-provider/package.json:20` |
| Omega browser over CDP | `browser: { cdpEndpoint }` uses `connectOverCDP`. `allowedOrigins` needs Chromium started with `--enable-automation` plus proxy/WebRTC switches (exact flags not given). Recording together with `cdpEndpoint` is unconfirmed | Report | docs/public-docs/integrations/tools/browser.md, browser-options.md |
| Playwright in Docker | `mcr.microsoft.com/playwright:v1.65.1-noble` exists (also 1.66.x). `chromium.connect` needs the same major.minor version; use `--init --ipc=host`; `run-server` has no auth, so never publish its port. Start the screencast before tracing; `fps` was added in 1.64 | Checked (tags, via the registry API) / Report (the rest) | mcr.microsoft.com/v2/playwright/tags/list; playwright.dev/docs/docker, /api/class-screencast |
| Future AGI evals | `@future-agi/agent-learning-kit` 0.4.1 on npm (Apache-2.0). `LocalEvaluator` runs heuristics only. Custom rubrics run in the cloud via `EvalTemplateManager.createTemplate` + `Evaluator.submit` + `handle.wait`; `HybridEvaluator` + `OllamaLLM` work offline. There's a free Developer plan | Checked (npm) / Report (API) | docs.futureagi.com/reference/typescript/future-agi-agent-learning-kit |
| Omega → Future AGI traces | `FI_API_KEY`, `FI_SECRET_KEY`, `FI_PROJECT_NAME`, `OMEGA_FI_CAPTURE_CONTENT=true`; traces appear in the Observe view. Without `FI_PROJECT_NAME`, traces split across one project per agent | Report (matches §2) | omega docs/public-docs/integrations/observability/futureagi.md |
| GitHub reviews | `comments[]` take `path, body, line, side, start_line, start_side`. One out-of-diff line fails the whole review with 422, so parse the diff hunks and move other notes into `body` | Report | docs.github.com/en/rest/pulls/reviews |
| GitHub tokens and polling | `author: null` when the commit email isn't linked to an account. A fine-grained PAT needs Contents, Pull requests and Issues read/write plus Metadata, Actions and Commit statuses read (there is no Checks permission to give), at 5,000 requests/h; give it **no Workflows permission**. A `304` reply to `If-None-Match` doesn't count against the rate limit | Report | docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api |
| Imposter commits | There's no GitHub API for this. Fetch only `refs/heads/*` and `refs/tags/*` into a bare mirror, then run `git for-each-ref --contains <sha> refs/heads refs/tags` | Report (standard git) | — |
| Publish times | Maven: `search.maven.org/solrsearch/select?q=g:<g>+AND+a:<a>+AND+v:<v>&core=gav&wt=json` → `response.docs[0].timestamp` (ms). Indexing lags, so treat `numFound == 0` as too new (fail closed), with a fallback to a `HEAD` request for the POM's `Last-Modified` on repo1. npm: the full packument's `time[<version>]` | Report | github.com/dependency-check/DependencyCheck/issues/7889; github.com/npm/registry docs |
| gitleaks | `gitleaks git --log-opts="<base>..<head>" --redact --report-format json --report-path <f>`. Image `ghcr.io/gitleaks/gitleaks:v8.30.1` exists. MIT licence; v8 is in security-fixes-only mode. The GitHub Action needs a paid licence for org repos, so we use the CLI | Checked (tag) / Report (the rest) | github.com/gitleaks/gitleaks |
| Look-alike names | `namespace-guard` 0.23.0, MIT (npm), provides `skeleton()` and `confusableDistance()`. Thresholds from research: Damerau-Levenshtein ≤ 1 for names of ≤ 5 characters, ≤ 2 for longer ones, gated by package age | Checked (npm) / Report (thresholds) | Vu et al. 2020; Neupane et al., USENIX Security 2023 |
| petclinic history | Spring Boot version per commit: 2.7.3 `a5cbb85` (Oct 2022), 3.0.0 `dade7fc` (Dec 2022), 3.3.5 `a50bfb6` (Nov 2024), 3.4.0 `300597f`, 4.0.0 `3e1ce23` (Nov 2025), main 4.2.0 `3be767b` (Nov 2026). At `a50bfb6`: Java 17, 15 test classes. The MySQL and Postgres tests skip themselves without Docker (`@Testcontainers(disabledWithoutDocker = true)`; `assumeTrue(…isDockerAvailable())`) | Checked | spring-projects/spring-petclinic git log |
| Run host | Closing a MacBook lid sleeps it even with `caffeinate`. `sudo pmset -a disablesleep 1` works but persists across reboots. A small DigitalOcean or Hetzner VM avoids both problems | Report (secondary sources for macOS) | — |
| Tirion 0.5.0.983 (installed) | `tirion permissions tools`: MCP tools are named `mcp__<server>__<tool>`; rule `MCP(<pattern>)` in `[permissions] allow/deny`; deny wins; an unmatched MCP tool is `ask`, and `fail-on-ask` exits non-zero on any ask. `--allow-tool` = "allow only matching tools" (hides the rest, built-ins included). `tirion skills paths` lists `.tirion/skills` and `.agents/skills` at the workspace root; all 12 of our skills found and valid. `--output-schema` and `tirion vortex` still exist | Checked | `tirion --help`, `tirion permissions tools`, `tirion permissions check`, `tirion skills paths --json`, `tirion skills validate` |
| Rules | Judges run the pull-the-plug test themselves; other AI tools are allowed if listed in the README. Nothing says whether judges bring API keys, so we ship a keyless replay mode | Report | wemakedevs.org/hackathons/nightshift, /rules |

**Decisions from this check:** listed in `SPEC.md` under "What changed in v3.1".

---

## Open questions

Settle these on Day 1. Each is small, and each has a fallback.

| # | Question | How to settle | Fallback |
|---|---|---|---|
| Q1 | ~~Is Vortex available on a free SonarQube Cloud org?~~ **Closed: no, it's a paid add-on (§8).** | — | Gate 4 = SonarQube MCP Server check; Gate 5 stays required |
| Q2 | ~~Where does Tirion discover skills?~~ **Closed: `.agents/skills/` or `.tirion/skills/` (§8).** | — | `[skills] extra_folders` |
| Q3 | `qualitygates/project_status` response for a PR | Call it on the target fork's first PR (shape from the report in `sonarqube-gate` skill) | Parse `sonar qg status --format json` |
| Q4 | SonarQube Cloud PR analysis time for petclinic | Time the first PR | Raise the Verify wait budget; poll `project_pull_requests/list` with backoff |
| Q5 | ~~Can a restarted worker take its case back at once?~~ **Answered: no, it waits for the lease window (§8).** | — | `leaseVisibilityMs: 15000` + `renewLease` every 5 s |
| Q6 | ~~Does `runDueOmegaDurableTaskSchedules` take a custom queue port?~~ **Answered (report): yes, `OmegaDurableTaskDueRunQueuePort`.** | Confirm the type in M1 | Call `omegaDurableTaskScheduleDueState` ourselves |
| Q7 | ~~Future AGI eval from TypeScript with a custom rubric?~~ **Answered: `agent-learning-kit` 0.4.1, cloud templates (§8).** | Confirm the `evalType`/`outputType` enum values in the installed `.d.ts` | Offline `HybridEvaluator` + `OllamaLLM` |
| Q8 | Which petclinic commit gives real breaks under 200 lines? **Narrowed: start at `a50bfb6` (Boot 3.3.5).** | See Q16 | Seed real, disclosed breaking commits in our fork |
| Q9 | Omega governed browser + `cdpEndpoint` + recording together? **Partly answered: CDP works, needs `--enable-automation` and extra switches; recording unconfirmed.** | Optional spike in M4 | **Decided:** Witness uses plain Playwright |
| Q10 | ~~Does `api/hotspots/search` accept `pullRequest`?~~ **Answered (report): yes, Browse permission; endpoint marked deprecated.** | — | `api/issues/search` with bug and vulnerability types |
| Q11 | ~~Which Playwright image tag?~~ **Closed: `mcr.microsoft.com/playwright:v1.65.1-noble` (§8).** | — | — |
| Q12 | ~~How to limit `gitleaks git` to a range?~~ **Answered: `--log-opts="<base>..<head>"` (§8).** | Confirm with `gitleaks git --help` | `git diff <range>` piped to `gitleaks stdin` |
| Q13 | Do evidence images on `nightcrawler/evidence` render in PR bodies? **Partly: pin raw URLs to the commit SHA, not the branch.** | Post one test PR body | Link to the UI evidence page |
| Q14 | ~~Exact name for allowing an MCP tool in a headless `fail-on-ask` run?~~ **Closed: permission rules `MCP(mcp__sonarqube__*)` plus `deny` for write tools in the worker's settings TOML (§8).** | — | — |
| Q15 | Does `analyze_code_snippet` work with an OSS-plan user token, and how long does it take per file? | One call from the Verifier spike | Gate 4 shows `skipped`; Gate 5 decides |
| Q16 | Which patch and minor upgrades from `a50bfb6` break the build or tests within 200 lines? | Day-1 trial in `DockerSandbox`: Boot 3.3.5 → latest 3.3.x, then → 3.4.x, run `./mvnw -B test` | Seed real, disclosed breaking commits |
| Q17 | ~~Do Claude Code and Tirion both load `.agents/skills`?~~ **Closed: yes. Claude Code through the `.claude/skills` link; `tirion skills validate` finds all 12 (§8).** | — | — |
