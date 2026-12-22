# Feedback notes for the Tirion and Omega form

Running notes, added as we hit them. Facts only: what we tried, what happened, what would have helped.

## Omega

- 2026-12-18: Cookbook recipes import `@omega/core`, while apps must install `@future-agi/omega-core`
  (the `@omega` npm scope belongs to someone else). The installation page explains it, but a newcomer
  copying a recipe hits it first. A one-line note at the top of every recipe would help.
- 2026-12-18: The hackathon resources page says the cookbook has 60 recipes; the cookbook README says 78.
- 2026-12-18: Worked well: every recipe runs with no API key and states its limits (e.g. "the step running
  at the crash runs again"). That made the durability design much easier to get right.
- 2026-12-18: Not obvious from the docs: how to combine a workflow checkpoint (stage level) with a
  journaled epoch (side effects inside a stage). A recipe showing both together would help.
- 2026-12-19: Worked well: the browser docs state exactly what is supported (Chromium yes, WebKit refuses
  `allowedOrigins`) and that the package surface is experimental. The recorded browser session (JSONL,
  survives a restart) fits an overnight agent perfectly.
- 2026-12-19: The browser package is published as `@future-agi/omega-browser-tools-provider`, but the
  docs' import lines say `@omega/browser-tools-provider`, the same naming trap as core.
- 2026-12-19: Memory has many building blocks (provenance, explainable recall, write gate, expiry,
  promotion queue) spread over five recipes. A recipe that combines them for "learn from a team's
  history" would save time.
- 2026-12-19: The browser docs page says its receipt was taken on version 1.0.1, while npm has 1.5.0,
  which depends on `playwright` 1.65.1 exactly. A version table on that page would help.
- 2026-12-19: The work queue keeps a dead worker's case until its lease window ends (30 s by default),
  even when the same worker id restarts. A call to release a dead worker's leases would make resume
  instant.
- 2026-12-19 (M1): an expired lease stays `leased` in `list()` until something calls `lease()` or
  `expireLeases()`. Our per-workspace cap counted only `queued` items, so a killed case was never
  picked up again until we called `expireLeases()` before each lease. A `tenantCaps` option on
  `createWorkQueue` would remove that wrapper.
- 2026-12-19 (M1): a failed `activity` step is final within its epoch ("cannot replace failed with
  started"), so a retry needs a new `epochId`. A started-but-unfinished step needs `takeOverStepIds`
  after `planOmegaDurableTaskRecovery`. Both are right, but neither is obvious from recipe 42.
- 2026-12-19 (M2): an edge `condition.path` is resolved against `{ output: ... }`, and a tool step's result
  sits under `content`, so the working path is `output.content.verdict`. A path like
  `nodes.screen.content.verdict` (the template syntax) silently matches nothing and the edge is always taken.
  A warning for a path that never resolves would have saved a spike.
- 2026-12-19 (M2): `preActionAuthorizer` applies to agent tool calls only, not to workflow `toolStep`
  nodes. Sensible, but the docs don't say so.
- 2026-12-19 (M2): `FileSubagentSessionStore` needs a writable `OMEGA_HOME` for its encryption key and
  fails with `OMEGA_STORE_KEY_UNAVAILABLE` otherwise; `confineShell: "auto"` fails inside another macOS
  sandbox (`sandbox_apply: Operation not permitted`). Clear errors, both.
- 2026-12-19 (M3): `createMemoryWriteGate().screen({ content: "..." })` type-checks loosely in JS and
  silently screens nothing; the content must be `{ text }`. A runtime error for a non-object would help.
- 2026-12-19 (M3): one `skipped` check in a ground-truth receipt turns `decidePromotion` into
  `needs_human` (`oracle_insufficient`). Reasonable, but worth a line in the promotion docs.
- 2026-12-20 (live bug): after a worker was SIGKILLed mid Reproduce step, the restarted worker failed the step
  with "DockerSandbox source root has a foreign stale lease owned by process 67783; cross-process sharing or
  automatic stale-lease reclamation is unsupported". `DockerSandbox` (1.5.0, `CrossProcessSourceRootLease` in
  `dist/sandbox.js`) keeps a lease file per source root at `<tmpdir>/.omega-<uid>/source-root-leases/...`;
  it even detects that the owner is dead ("stale") and still refuses, and there is no API to reclaim it. The
  lease has no host id, so a caller can't safely judge a pid; the leftover container (labelled
  `com.futureagi.omega.docker-sandbox`) carries no root or owner either. We record our own owner file
  (host, pid, start time) before each run, and on a step takeover clear the lease and containers only for
  this host's dead process, re-implementing Omega's private path and file format. What would help: a
  documented `reclaimStaleLease(root)` (or an opt-in `staleLease: "reclaim"` policy) that checks pid plus
  start time, a host id in the lease, and the root and owner as container labels. The docs don't mention
  the lease at all, and a durable workflow's "take over the started step" is exactly when it bites.
- 2026-12-21: `DockerSandbox` anti-leak false positive on macOS (Docker Desktop). A dependency prefetch
  (`mvn dependency:go-offline`, worktree entries listed in `antiLeak.readOnlyPaths` and
  `commandMutationMetadataOnlyPaths`) ran 17 minutes and exited 0, then failed with "Sandbox anti-leak
  policy detected command mutation of protected path: .devcontainer (the command ran and exited 0; its
  changes stay: the restored copy does not match) (and 4 more protected paths, reported to onViolation)".
  `git status` in the worktree was clean afterwards: no file content changed. The only difference we could
  see is directory metadata (mtimes rewritten by the restore). The error doesn't say which attribute
  differed, and "its changes stay" sounds alarming when nothing changed. What would help: name the
  attribute (mode, mtime, owner, xattr) and both values, and document which metadata the check compares
  on bind mounts where Docker Desktop's file sharing can change it. Our workaround: stop mounting the
  worktree for the prefetch and give it a scratch folder with only `pom.xml` (which also exposes less of
  the repo to a networked container).

## Tirion

- 2026-12-18: The headless contract (`--format result-json`, `exit_classification`, exit codes) is clear
  and complete. Worked well.
- 2026-12-18: No general `--model` flag for headless runs; the model has to come from a settings file or
  `--build-provider-profile`. A plain `--model` would make worker setups simpler.
- 2026-12-18: Skill discovery paths are on a reference page that isn't linked from the Skills guide.
- 2026-12-18: Not clear from the docs whether Vortex (SonarQube in the loop) works on a free SonarQube
  Cloud organization.
- 2026-12-19: Answered. Vortex is a paid add-on (SonarQube Cloud Enterprise or annual Team plan), not
  on the Free or OSS plans. The hackathon page says "SonarQube checks built in", which made us plan
  around Vortex. A free tier, or hackathon access, would let entrants use the deep integration. We use
  the SonarQube MCP Server instead. (Also to ask on the hackathon Discord.)
- 2026-12-19: Tirion doesn't read `.claude/skills/`, only `.tirion/skills/` and `.agents/skills/`. Repos
  shared with Claude Code need a link or `[skills] extra_folders`. Reading `.claude/skills/` too would
  help.
- 2026-12-19: `--output-schema` is refused with local models on turns that offer tools. That's
  documented, but easy to miss when planning a worker. We build our ChangeSet from `git diff` instead.
- 2026-12-19: The exact `--allow-tool` name for an MCP tool in a headless `fail-on-ask` run isn't shown
  with an example in the MCP page. Found it with `tirion permissions tools` (very good: names, patterns and
  examples in one table) and `tirion permissions check` (shows the winning rule). The flag name
  `--allow-tool` reads like "also allow" but means "allow only these", which is easy to get wrong.
- 2026-12-19: `tirion skills paths --json` and `tirion skills validate` made checking our skills folder
  quick: all 12 found and valid.

- 2026-12-22: headless Tirion run by our Fixer with a clean environment (no inherited env, for safety)
  exited 1 in under a second with no result JSON. Reproduced by hand: with no `HOME` it fails with "could
  not resolve a durable tirion home; set TIRION_HOME"; with `HOME` but a PATH without `~/.local/bin` it
  fails with "This Claude plan is unavailable. Check the session's provider and try again." It works with
  `HOME`, `USER`, `TMPDIR` and a PATH that includes the directory of the `claude` CLI. What would help: say
  in that error that the Claude-plan provider needs the `claude` CLI on PATH (and which path it looked
  for), and list the environment a headless run needs in the docs.

## SonarQube Cloud

- 2026-12-18: `sonarcloud.io/web_api` returned 403 to an automated reader, so endpoint response shapes
  had to be checked by calling the API.
- 2026-12-19: The Free plan analyses a pull request only after it's merged into main. You need the OSS
  plan for PR analysis, and the plan names don't make that obvious.
- 2026-12-19: The SonarQube MCP Server's `analyze_code_snippet` (local analysis with no paid add-on) is
  marked deprecated, with no clear free replacement for checking code before a push.
- 2026-12-19: `api/qualitygates/project_status` for a PR doesn't return the commit SHA it analysed, so
  you need a second call (`api/project_pull_requests/list`) to know the result is current.

## Future AGI (beyond Omega)

- 2026-12-18: `ai-evaluation` was renamed `agent-learning-kit`; old READMEs still show the old name.
  Custom LLM-as-judge is documented for Python, not TypeScript.

## GitHub (not a sponsor, but it shaped the design)

- 2026-12-22: fine-grained personal access tokens offer no "Checks" permission, so
  `GET /commits/{ref}/check-runs` is refused for a token scoped to one repo. We read CI from the Actions
  runs API (`Actions: read`) and commit statuses (`Commit statuses: read`) instead. The refusal looked like
  "no branch" in our first version; the Watchman now checks the branch first and names the missing permission.

- 2026-12-22 (SonarQube MCP Server, latest image): `analyze_code_snippet` now takes `fileContent` + `language`
  (+ optional `projectKey`, `scope`) and rejects the old `codeSnippet`/`fileName` call with "property 'fileName'
  is not defined in the schema". The first call after start also answers "Server initialization is taking longer
  than expected" (as `isError`), so a client must retry. A versioned changelog note for the argument rename would
  have saved us a failed night run.
- 2026-12-22 (SonarQube MCP Server, same image): each issue's text is now `primaryMessage`, not `message`. Our parser
  threw on it, which would have recorded a real finding as "skipped". Found by analysing deliberately bad Java by hand.
  A published output schema for the tool would help.
