# Research brief: open questions for NightCrawler

> Paste everything below the line into Gemini Deep Research. It is self-contained: Gemini has not
> seen our other files. When the answers come back, add the verified ones to `docs/research.md` with
> their sources, and close the matching open question.

---

## Who we are and what we need

We are building **NightCrawler** for the WeMakeDevs "Night Shift" hackathon (December 17–23, 2026,
sponsors Sonar and Future AGI). It is an overnight CI crew written in TypeScript (Node 22.18+):
- agents run on **Omega**, Future AGI's open-source agent framework (github.com/future-agi/omega, v1.5.0);
- code changes are made by **Tirion**, Sonar's coding agent, run headless with `tirion --prompt`;
- every fix must pass **SonarQube Cloud** checks;
- builds and tests run in **Docker** with no network;
- a web app under test (a fork of `spring-projects/spring-petclinic`) is checked in **Chromium** with
  **Playwright**;
- a "Sentinel" stage screens commits and dependencies (OSV.dev, gitleaks, GitHub commit verification)
  before anything runs.

We need **facts we can code against tomorrow**: exact API names, flags, request and response shapes,
versions, limits and known bugs, as of **December 2026**.

## Rules for your answers

1. **Primary sources only:** official docs, the project's own GitHub source code (give the file path,
   and the commit or tag you read), official release notes, or a live API response. Blog posts only to
   find a primary source, never as the source.
2. **Never guess.** If you can't confirm something, write **"NOT VERIFIED"** and say what you tried.
   A clear "unknown" is worth more to us than a plausible answer.
3. **Exact names.** Quote API names, CLI flags, field names and error codes exactly as the source writes
   them. Say which version they apply to.
4. **Naming trap:** Omega's docs and examples import `@omega/core`, `@omega/memory`, etc. Those are
   internal workspace names. The packages published on npm are `@future-agi/omega-core`,
   `@future-agi/omega-memory`, `@future-agi/omega-sdk`, `@future-agi/omega-browser-tools-provider`, etc.
   The `@omega` npm scope belongs to an unrelated third party. Never recommend installing from it.
5. **Format per question:** answer in 1–5 sentences → exact code, command or JSON shape if any →
   source URL(s) with the date checked → confidence (high / medium / low) → caveats or known bugs.
6. End with a short list of **anything that would change our design** (for example "this API does not
   exist", "this is paid-only", "this has a known bug").

## What we already know (don't spend time re-confirming these)

- Omega v1.5.0 has `defineWorkflow`, `AgentWorkflowRunner` (`.resume()`), `runOmegaDurableTaskEpoch`,
  `SqliteOmegaDurableTaskJournalStore`, `createWorkQueue`, `createWorkQueueSqliteEventStore`,
  `SubagentSupervisor`, `createShellSubagentProfile`, `LocalSandbox`, `DockerSandbox` (`network: "none" | "full"`),
  `composePreActionAuthorizers`, `createDefaultDenyPreActionAuthorizer`, `FileOmegaAuditLogStore`,
  `createSpendBudgetLedger`, `createOmegaEvidenceProofReceipt`, `decidePromotion`, memory
  (`FileMemoryStore`, `createTenantScopedMemoryStore`, `createMemoryWriteGate`) and browser sessions
  (`createGovernedBrowserAgent`, `createRecordingBrowserSessionProvider`). Workflow checkpoints are taken
  between supersteps, so the step running at a crash runs again.
- Tirion headless: `tirion -C DIR --prompt - --format result-json --result-file F --access workspace
  --prompt-permission-mode fail-on-ask --shell-sandbox required --allow-network=deny --timeout N
  --max-model-requests N --output-schema @file --ephemeral`. The result JSON has `outcome.status`,
  `exit_classification`, `usage.session`, `structured_output` and `vortex`. There is no general `--model` flag.
- OSV `POST /v1/querybatch` works for Maven (`group:artifact`) and returns `results[].vulns[].{id, modified}`;
  malicious packages have `MAL-` ids.
- Playwright `page.screencast.start({ path, onFrame, size, quality })` exists from v1.59; latest is 1.66.
- GitHub's commit `verification` object has `verified`, `reason`, `signature`, `payload`, `verified_at`.

---

## P0: blockers for the build on Sunday, Dec 20

### 1. Tirion "Vortex" (SonarQube inside Tirion's loop)
- Does Vortex work with a **free** SonarQube Cloud organization analysing a **public** repo? Which
  token type does `TIRION_VORTEX_TOKEN` need (user token, project analysis token, organization token)?
- What exactly does `tirion vortex setup --cloud eu --organization <org> --project <key>` write, and what
  does `tirion vortex status` print when it works and when it doesn't?
- In the headless result JSON, what are all possible values of `vortex.phase`, `vortex.analysis.scope`
  and `vortex.analysis.change_status`? Can Vortex be skipped silently, and how do we detect that?
- Where to look: tirioncode.com/docs, tirioncode.com/reference, github.com/tirioncode/tirion.

### 2. Tirion headless: model choice, cost and skills
- How do we choose the model for a headless run with no `--model` flag? Show the settings file format
  (`[model_profiles]`, `[roles]`, `TIRION_SETTINGS_PATH`, `--build-provider-profile`) with a working
  example for one hosted provider and for a local Ollama model.
- Is `usage.session` in dollars, tokens or both? Is it filled when using Ollama?
- Where does Tirion look for skills (`SKILL.md` folders)? Is there a `tirion skills paths` command? Does
  it read a project's `.claude/skills/` folder, and does it read `AGENTS.md` automatically?
- Known bugs with `--shell-sandbox required` on macOS (we saw `/tmp` resolving to `/private/tmp` cause
  permission failures). Any fix or flag?
- What does `--output-schema` do when the model's output doesn't match the schema?

### 3. Omega: fast resume after `kill -9`, and multi-process safety
- In `createWorkQueue`, what are `leaseVisibilityMs`, `renewLease`, `expireLeases` and `lease(workerId, { tenantId, kind })`
  exactly (signatures, defaults)? After a worker is killed and restarted **with the same `workerId`**,
  can it take its own leased item back at once, or must the lease expire first?
- Is `createWorkQueueSqliteEventStore` safe when **several worker processes** (not threads) use the same
  SQLite file at once? Same question for `SqliteOmegaDurableTaskJournalStore`. Does Omega set WAL mode
  and `busy_timeout`, or must we?
- Is `FileMemoryStore` (one JSON file) safe with several processes writing? If not, which Omega memory
  backend is (the package has a `backends` folder: is there a SQLite one)?
- Does `runDueOmegaDurableTaskSchedules` accept a custom queue port (`OmegaDurableTaskDueRunQueuePort`)
  so a due schedule can enqueue into our work queue? Show the type.
- Where to look: github.com/future-agi/omega `packages/core/src` (process-queue, durable-task,
  durable-run), `packages/memory/src`, and cookbook recipes 39, 41, 42, 43 and 73.

### 4. Omega guard APIs: exact option shapes
- The exact options of `createDefaultDenyPreActionAuthorizer` and `composePreActionAuthorizers`
  (cookbook recipe 14), with a minimal example that allows one tool for one agent.
- `createSyscallTable`, `capabilitySet` and `FileOmegaAuditLogStore` (cookbook recipe 19): constructor
  options, how the HMAC key is supplied, and the CLI command that verifies a ledger.
- `DockerSandbox`: all options. Can it set `--cap-drop ALL`, `--security-opt no-new-privileges`,
  read-only root filesystem, tmpfs, `--pids-limit`, a non-root user, and attach to a **custom internal
  Docker network** (needed to put an app container and a Chromium container together with no internet)?
  If not, what is the recommended way to run such containers under Omega?

### 5. SonarQube Cloud Web API for pull requests
- Exact JSON response of `GET /api/qualitygates/project_status?projectKey=<key>&pullRequest=<n>`.
- How to tell that the analysis of a PR's **latest commit** has finished: `GET /api/ce/activity` filters
  (`component`, `type`, `status`, PR parameter?), and how to match the task to the head SHA.
- Does `GET /api/hotspots/search` accept `pullRequest`? What permissions and token type does it need on
  a free public project?
- Typical time from push to PR analysis result for a small Maven project using
  `SonarSource/sonarqube-scan-action@v7` in GitHub Actions.
- Rate limits of the SonarQube Cloud Web API, and the 429 behaviour.
- Does the free plan analyse pull requests and decorate them on GitHub for a public repo?

### 6. Target repo: which old spring-petclinic commit?
- We fork `spring-projects/spring-petclinic` and reset it to an older commit, so that **patch and minor**
  dependency upgrades cause real, small build or test failures (fixable in under 200 changed lines).
  Which commits or tags (Spring Boot 2.7.x? early 3.x?) are good candidates? What breaks when you bump
  Spring Boot, Thymeleaf, H2, Testcontainers, etc. by one minor version from there?
- How long does `./mvnw test` take on that commit? Which Java version does it need?
- Does it have the actuator health endpoint, and a UI flow (find owner, add pet, add visit) that a
  Playwright script can drive?
- Roughly how many SonarQube issues does it have (bugs, code smells, hotspots)?

---

## P1: needed by Tuesday, Dec 22

### 7. Omega browser package with Chromium in another container
- Can `createGovernedBrowserAgent` (or `createDrivingBrowserSessionProvider`) drive a Chromium that
  runs in a **separate Docker container**, using `cdpEndpoint`? Does `allowedOrigins` still apply then?
  Can session recording (`createRecordingBrowserSessionProvider` + `createAgentBrowserJsonlStateStore`)
  be used at the same time?
- Which Playwright version does `@future-agi/omega-browser-tools-provider` 1.5.0 depend on? Is it ≥ 1.59
  (needed for `page.screencast`)?
- Where to look: `packages/browser-tools-provider/src` (`driving-session-provider.ts`,
  `session-provider.ts`, `governed-agent.ts`) and `docs/public-docs/integrations/tools/browser*.md`.

### 8. Playwright in Docker
- The official Playwright Docker image name and tag for v1.66 (for example `mcr.microsoft.com/playwright:v1.66.0-noble`?).
  Must the image version match the npm `playwright` version exactly?
- Best way to connect from our Node worker to Chromium in a container: `chromium.launchServer` +
  `chromium.connect`, or `connectOverCDP`? Version-matching rules and limits of each.
- Does `page.screencast` work in headless Chromium inside Docker? CPU cost at 5 fps, 960×540?
- Does `context.tracing` work at the same time as `page.screencast`?

### 9. Future AGI evaluation from TypeScript
- Can `@future-agi/agent-learning-kit` (or its `LocalEvaluator`) run an **LLM-as-judge with a custom
  rubric** from TypeScript/Node? Show a working example. If it's Python-only, what is the CLI or HTTP
  API we can call from Node?
- Which API keys does it need (`FI_API_KEY`, `FI_SECRET_KEY`?), and what does it cost?
- Confirm that Omega sends traces to Future AGI natively when `FI_API_KEY`, `FI_SECRET_KEY`,
  `FI_PROJECT_NAME` and `OMEGA_FI_CAPTURE_CONTENT=true` are set. Where do the traces show up?

### 10. GitHub API details
- `POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews` with `event: "COMMENT"` and `comments[]`:
  current field names (`line`, `side`, `start_line`, `position`?), limits on the number of comments, and
  errors when a line is outside the diff.
- Is a commit's top-level `author` field `null` when the commit email isn't linked to a GitHub account?
- **Fine-grained personal access token:** the minimum permissions to push branches, open draft PRs,
  post PR reviews and comments, add labels, and read commits on **one** repository. Can a fine-grained
  token do all of this on a fork we own? Rate limits for fine-grained tokens.
- Is there an API to tell whether a commit SHA belongs to a repository itself or only to its fork
  network (the "imposter commit" problem)? If not, is `git for-each-ref --contains <sha>` on a fresh
  mirror the right check?
- Do images linked from a PR body using `raw.githubusercontent.com/<owner>/<repo>/<commit-sha>/<path>`
  render inline? Does it work for a branch whose name contains a slash (`nightcrawler/evidence`)?
- With no public URL for webhooks (the crew runs on a laptop), what is the recommended way to get PR
  events: polling with ETags (and do conditional requests count against the rate limit?), or a relay?

### 11. Package publish times (for a 72-hour cool-off on brand-new versions)
- Maven Central: the API that returns the publish time of `group:artifact:version`
  (search.maven.org Solr API? central.sonatype.com API?), with an example response.
- npm registry: confirm the `time` field of `https://registry.npmjs.org/<package>`.
- OSV.dev: rate limits or usage terms for the API, and whether it covers Maven malicious packages well.

### 12. gitleaks
- How to scan only a commit range with `gitleaks git` in v8 (`--log-opts`?). Show the exact command.
- The JSON report fields, and the flag that redacts secret values in the report (`--redact`?).
- The official Docker image name, and the license.

---

## P2: nice to have

### 13. Look-alike author names and package names
- Unicode TR39 confusables: an npm library that computes the "skeleton" of a string for confusable
  detection, with its license and maintenance status.
- What edit-distance thresholds do published typosquatting detectors use for package names?

### 14. Running unattended for 6+ hours on macOS
- Reliable ways to keep a Mac awake with Docker Desktop running for 7+ hours (`caffeinate -dimsu`,
  Docker Desktop settings), and known Docker Desktop problems in long runs (disk space, VM memory,
  sleep). Is a cheap Linux VM safer, and what is the simplest option?

### 15. Hackathon rules
- From the WeMakeDevs Night Shift pages (overview, rules, resources, judges, FAQ): does the 6-hour run
  log have to come from the final version of the code? Must the pull-the-plug test work for judges
  **without our API keys** (so we need a recorded replay mode)? Any rule on how SonarQube must be
  connected (one project for the agent repo only, or also for target repos)? Anything about using other
  AI tools for documentation?

---

## Output we want back

1. One section per question above, in the format from "Rules for your answers".
2. A summary table: `# | question | answer in one line | confidence | source`.
3. A list of "this changes the design" items, most important first.
4. A list of everything marked NOT VERIFIED.
