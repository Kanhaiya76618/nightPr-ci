---
name: sonarqube-gate
description: How NightCrawler reads SonarQube Cloud (PR quality gate, issues, analysis status), sets up PR analysis on the target fork, and keeps the crew repo's own gate green. Use when writing src/tools/sonar*, the Verify stage's gate step, the Watchman's sonar_issue cases, the target fork's GitHub Actions workflow, or when fixing a Sonar issue in this repo.
---

# SonarQube in NightCrawler

Sonar appears in four places. Know which one you are touching.

| Where | What | Who reads it |
|---|---|---|
| Crew repo gate | SonarQube Cloud analyses `nightPr-ci` on every push; gate must pass on `main` | Judges (qualification) |
| Gate 3 (pre-push) | Tirion's Vortex analysis of the task's changes | Verifier, from `tirion-result.json` |
| Gate 4 (PR) | SonarQube Cloud PR analysis on the target fork | Verifier, via Web API |
| Work source | Open issues on a green repo become `sonar_issue` cases | Watchman |

## Web API (SonarQube Cloud)

- Base `https://sonarcloud.io`, header `Authorization: Bearer <token>`. Token per workspace, never logged.
- On HTTP 429 back off for minutes. Retries only for reads.

| Purpose | Call |
|---|---|
| Analysis of a PR's head finished? | `GET /api/ce/activity?component=<projectKey>&type=REPORT&ps=20` (needs token); match the PR and newest task status `SUCCESS` |
| PR gate | `GET /api/qualitygates/project_status?projectKey=<key>&pullRequest=<n>` → `projectStatus.status` `OK` or `ERROR`, plus `conditions[]` |
| Branch gate | same with `branch=<name>` |
| New issues on a PR | `GET /api/issues/search?componentKeys=<key>&pullRequest=<n>&resolved=false&ps=500` |
| Open issues on main (work source) | `GET /api/issues/search?componentKeys=<key>&branch=<main>&resolved=false&impactSeverities=HIGH,MEDIUM&ps=100` |
| Measures | `GET /api/measures/component?component=<key>&metricKeys=coverage,new_coverage,code_smells` |

The exact response shape of `project_status` for a PR is unverified (open question Q3): record a real
response as a test fixture on Day 1 and validate it with Zod.

**Waiting for the gate** is a journaled activity: poll `ce/activity` with backoff (5 s, 10 s, 20 s, …,
max 60 s) up to the Verify budget (default 15 min), then read the gate. Time-out → `needs_person` with
the PR link, never "passed".

**Safe issues for night fixes** (`sonar_issue` cases): code smells and bugs with a known small fix,
one issue per case (case id = issue key), not security hotspots, not in test files, not in generated
code. Everything else goes to the report as a count.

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
      - run: ./mvnw -B verify
      - uses: SonarSource/sonarqube-scan-action@v7
        env: { SONAR_TOKEN: "${{ secrets.SONAR_TOKEN }}" }
```

Maven projects can also use `mvn sonar:sonar` with `sonar.organization`/`sonar.projectKey` in `pom.xml`.
Measure the analysis time on the first PR (open question Q4).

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
