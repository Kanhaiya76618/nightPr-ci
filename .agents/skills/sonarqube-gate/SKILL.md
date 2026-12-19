---
name: sonarqube-gate
description: How NightCrawler reads SonarQube Cloud (PR quality gate, issues, analysis status), sets up PR analysis on the target fork, and keeps the crew repo's own gate green. Use when writing src/tools/sonar*, the Verify stage's gate step, the Watchman's sonar_issue cases, the target fork's GitHub Actions workflow, or when fixing a Sonar issue in this repo.
---

# SonarQube in NightCrawler

Sonar appears in four places. Know which one you are touching.

| Where | What | Who reads it |
|---|---|---|
| Crew repo gate | SonarQube Cloud analyses `nightPr-ci` on every push; gate must pass on `main` | Judges (qualification) |
| Gate 4 (pre-push) | The Sonar check: SonarQube MCP Server `analyze_code_snippet` on each changed file, base vs fix (plus Vortex only if the org has it) | Verifier, via the MCP server |
| Gate 5 (PR) | SonarQube Cloud PR analysis on the target fork | Verifier, via Web API |
| Work source | Open issues on a green repo become `sonar_issue` cases | Watchman |
| Bug-hunt leads | Bugs, vulnerabilities and security hotspots become leads Hunter must prove with a failing test; PR reviews quote Sonar's analysis of that PR | Hunter |

## Web API (SonarQube Cloud)

- Base `https://sonarcloud.io`, header `Authorization: Bearer <token>`. Token per workspace, never logged.
- On HTTP 429 back off for minutes. Retries only for reads.
- Organization `kanhaiya76618`, Free plan (unlimited public lines of code; no separate OSS plan is
  offered). Project keys: `Kanhaiya76618_nightPr-ci`, `Kanhaiya76618_spring-petclinic-night`. The target
  scans from `.github/workflows/sonar.yml` (automatic analysis off). Confirm PR analysis on the first PR.

| Purpose | Call |
|---|---|
| Analysis of a PR's head finished? | `GET /api/project_pull_requests/list?project=<key>` → the entry with `key == "<n>"` and `commit.sha == <headSha>` (check `analysisDate` too). `api/ce/activity` has no PR filter |
| PR gate | `GET /api/qualitygates/project_status?projectKey=<key>&pullRequest=<n>` → `projectStatus.status` `OK` or `ERROR`, plus `conditions[]` |
| Branch gate | same with `branch=<name>` |
| New issues on a PR | `GET /api/issues/search?componentKeys=<key>&pullRequest=<n>&resolved=false&ps=500` |
| Open issues on main (work source) | `GET /api/issues/search?componentKeys=<key>&branch=<main>&resolved=false&impactSeverities=HIGH,MEDIUM&ps=100` |
| Measures | `GET /api/measures/component?component=<key>&metricKeys=coverage,new_coverage,code_smells` |
| Security hotspots (Hunter leads) | `GET /api/hotspots/search?projectKey=<key>&branch=<main>` or `&pullRequest=<n>` (Browse permission). The endpoint is marked deprecated: keep a fallback to `api/issues/search` with bug and vulnerability types |

Response shape (from the research report): `{ projectStatus: { status: "OK"|"WARN"|"ERROR"|"NONE",
conditions: [{ status, metricKey, comparator, periodIndex, errorThreshold, actualValue }], caycStatus } }`.
It carries no commit SHA, so match the SHA first (row above). Record a real response as a fixture on
Day 1 and validate it with Zod (Q3).

**Waiting for the gate** is a journaled activity: poll `project_pull_requests/list` with backoff (5 s, 10 s, 20 s, …,
max 60 s) up to the Verify budget (default 15 min), then read the gate. Time-out → `needs_person` with
the PR link, never "passed".

**Safe issues for night fixes** (`sonar_issue` cases): code smells and bugs with a known small fix,
one issue per case (case id = issue key), not security hotspots, not in test files, not in generated
code. Everything else goes to the report as a count.

## The Sonar check (Gate 4, SonarQube MCP Server)

- The Verifier talks to `sonarsource/sonarqube-mcp` (pinned tag, stdio, `SONARQUBE_TOKEN`,
  `SONARQUBE_ORG`) through an MCP client (`@modelcontextprotocol/sdk`, checked before adding).
- For each changed file, run `analyze_code_snippet` on the base version and on the fix, passing the file
  content. New issues are the ones on the fix that aren't on the base; match on rule and message, not
  line.
- Fail on any new issue of major severity or worse. Put minor ones in the report.
- Server down or tool missing → the gate is `skipped` (grey) with the reason, and Gate 5 still decides.
  Never count a skipped check as passed.
- The tool is marked deprecated upstream: pin the image tag and keep this gate optional.

## Target fork setup (PR analysis)

`.github/workflows/sonar.yml` on the target fork:

```yaml
name: build-test-sonar
on:
  push: { branches: [night-integration] }
  pull_request: { types: [opened, synchronize, reopened] }
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with: { fetch-depth: 0 }          # Sonar needs full history
      - uses: actions/setup-java@v4
        with: { distribution: temurin, java-version: "17", cache: maven }
      - run: >-
          ./mvnw -B verify org.sonarsource.scanner.maven:sonar-maven-plugin:sonar
          -Dsonar.organization=<org> -Dsonar.projectKey=<key>
          -Dsonar.host.url=https://sonarcloud.io
        env: { SONAR_TOKEN: "${{ secrets.SONAR_TOKEN }}" }
```

SonarQube Cloud's docs use the Maven plugin for Maven projects rather than the scan action. Pin
`actions/checkout` and `actions/setup-java` to full commit SHAs (our supply-chain rule). Measure the
analysis time on the first PR (open question Q4).

## Keeping the crew repo's gate green

- Never weaken the gate, exclusions or coverage settings (event rule).
- Fix issues as they appear, one commit per rule where practical: `fix(typescript:S3776): split verify() into steps`.
- Coverage on new code counts: write tests with the code.
- Usual offenders in TS: cognitive complexity (S3776), duplicated string literals (S1192), unused
  imports/vars, `any`, nested ternaries (S3358), empty catch, TODO comments (S1135).
- The crew's own repo is also a NightCrawler workspace (`crew-self`), so the crew opens draft PRs for
  its own safe Sonar issues; humans merge them.

## Optional tools

- SonarQube CLI: `sonar analyze --base <ref> --format json` (local changes), `sonar list issues
  --pull-request <n> --format json`, `sonar qg status`. Env `SONARQUBE_CLI_TOKEN`, `SONARQUBE_CLI_ORG`.
- SonarQube MCP server for interactive work (env names unverified).
