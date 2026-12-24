# NightCrawler

**An overnight CI crew that fixes your build while you sleep, and is honest about what it couldn't fix.**

[![Quality gate](https://sonarcloud.io/api/project_badges/measure?project=Kanhaiya76618_nightPr-ci&metric=alert_status)](https://sonarcloud.io/summary/overall?id=Kanhaiya76618_nightPr-ci)
[![CI](https://github.com/Kanhaiya76618/nightPr-ci/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Kanhaiya76618/nightPr-ci/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

[![Watch the NightCrawler demo on YouTube](docs/images/demo.jpg)](https://youtu.be/QRA2D30Dh7o)

**[Watch the demo (2:50)](https://youtu.be/QRA2D30Dh7o)** · [Read the article](https://dev.to/kanha_9650/i-built-an-ai-crew-that-fixes-your-build-while-you-sleep-15bh) · [Real pull requests](https://github.com/Kanhaiya76618/spring-petclinic-night/pulls?q=is%3Apr) · [Overnight log](docs/overnight/README.md) · [Recordings](videos/README.md)

It's 2 AM and a small change just broke the build. Everyone is asleep, and by 9 the whole team is stuck.
NightCrawler is a crew of [Omega](https://github.com/future-agi/omega) agents that takes the night shift: it reproduces
what broke, lets **Tirion** write the fix, and proves it with tests, a real browser and **SonarQube**. If you kill it
halfway, it carries on without doing anything twice.

Built for the Night Shift hackathon (WeMakeDevs, with Sonar and Future AGI).

## For judges: check it yourself

| What to check | Where |
|---|---|
| It survives a kill with no duplicates | `npm ci && npm run plug-test` ([no keys, no Docker](#try-it-no-keys-no-docker)) |
| It fixes real code | [Two merged and four waiting pull requests](#what-it-has-done-for-real) |
| Tirion built it | [Recordings of the build sessions](videos/README.md) |
| It runs unattended | [14 h 22 min overnight log](docs/overnight/README.md) |
| Its own code passes SonarQube | [SonarQube Cloud](https://sonarcloud.io/summary/overall?id=Kanhaiya76618_nightPr-ci) |
| What is planted, and what doesn't work yet | [Seeded breaks](#seeded-breaks) and [honesty notes](#honesty-notes) |

## What it has done for real

All on [spring-petclinic-night](https://github.com/Kanhaiya76618/spring-petclinic-night), on 2026-12-22 and 23:

![Tirion's fix on the left, the case moving through its stages in NightCrawler on the right](docs/images/live-fix.jpg)

| Pull request | What happened | Ending |
|---|---|---|
| [PR 1](https://github.com/Kanhaiya76618/spring-petclinic-night/pull/1) | CI was red (a [seeded break](#seeded-breaks)). The crew reproduced it, fixed one line and added a test | Every gate passed: merged into `night-integration`, CI green again |
| [PR 2](https://github.com/Kanhaiya76618/spring-petclinic-night/pull/2) | Open SonarQube issue `java:S4684` in `OwnerController` | Draft, waiting for a person |
| [PR 3](https://github.com/Kanhaiya76618/spring-petclinic-night/pull/3) | Same rule in `VisitController`. The crew sent the first try back because its new test is skipped in some build types; Tirion rewrote it | Draft, waiting for a person |
| [PR 4](https://github.com/Kanhaiya76618/spring-petclinic-night/pull/4) | Same rule in `PetController`. The crew was killed with `kill -9` during Verify and resumed | Draft, waiting for a person |
| [PR 5](https://github.com/Kanhaiya76618/spring-petclinic-night/pull/5) | The bug hunt proved a wrong string comparison in `PetController` with a failing test, then fixed it | The SonarQube gate failed first (new code only 66.7% covered). On 23 December we restarted it by hand, Tirion wrote a new version, every gate passed, and the crew merged it into `night-integration` |
| [PR 6](https://github.com/Kanhaiya76618/spring-petclinic-night/pull/6) | The bug hunt's second case, in `OwnerController` | Draft: the eval rejected it (70 changed lines, and its new test is skipped in some build types) |

PRs 2 to 4 passed their tests, the browser check and the SonarQube Cloud gate. They still wait, because the local
SonarQube analyzer doesn't report that rule, so the crew could not prove the issue was gone. It says so and stops.

**Left alone overnight:** 14 hours 22 minutes on a laptop, from 19:04 to 09:26. It survived 3 network failures and
skipped 2,236 repeat alerts. The log and the morning report are in [`docs/overnight`](docs/overnight/README.md).

![The morning report: what was fixed and what needs a person](docs/images/morning-report.jpg)

## How it works

Every case goes through seven stages:

| Stage | What happens |
|---|---|
| Trigger | Red CI, an open SonarQube issue, a pull request or the nightly bug hunt opens a case |
| Screen | Checks commits, dependencies and text for attacks before any repo code runs |
| Reproduce | Runs the tests three times in a container with no network and no secrets |
| Investigate | The Detective agent names the likely cause |
| Change | Tirion writes the fix in its own worktree; the guard checks the diff |
| Verify | Tests three times, SonarQube, Chromium before and after, draft PR, SonarQube Cloud gate, eval, promotion decision |
| Deliver | Merges into `night-integration` only if every gate passed; otherwise it lands in "Needs you" |

**What it can't do:** there is no code path that merges to `main`, approves a PR, force-pushes or deletes a branch.

More: [`docs/architecture.md`](docs/architecture.md), [`docs/threat-model.md`](docs/threat-model.md),
[`docs/build-status.md`](docs/build-status.md) (every part and its Omega construct), [`SPEC.md`](SPEC.md).

## Try it: no keys, no Docker

Needs Node 22.18 or newer.

```bash
npm ci
npm run plug-test
```

This starts the crew on a recorded case, sends a real `SIGKILL` right after the stand-in for GitHub accepts a PR,
restarts, and counts every side effect. It ends with:

```text
Resumed case 3523ccf763b4 at Verify (stage 6 of 7). Skipped 5 finished stages and 22 finished steps.
side effects: push 1, pr 1, comment 1, label 1, merge 1, pr-body 1
duplicates: 0
```

To watch the same case in the web UI, start the crew with your email on its sign-in list, open
`http://127.0.0.1:8787`, enter that email, then the 6-digit code. Without a mail service the code is printed in the
terminal where the crew runs:

```bash
npm run build && npm run build:ui
NC_LOGIN_EMAILS="you@example.com=petclinic-team" node dist/index.js start
node dist/index.js run-now petclinic-team petclinic-night   # in a second terminal
node dist/index.js stop
```

To mail the codes instead, set `NC_RESEND_API_KEY` and `NC_MAIL_FROM` (a sender your [Resend](https://resend.com)
account may use). Scripts can still use a fixed token from `NC_API_TOKENS="token=workspace"`; the sign-in page takes it
under "Use an API token instead".

## Pull the plug, live

On 2026-12-22 we killed the whole crew while it was fixing a real issue on GitHub (PR 4 above):

```text
Resumed case 08f45ca93452 at Verify (stage 6 of 7). Skipped 5 finished stages and 26 finished steps.
```

It repeated only the SonarQube check that the kill interrupted, and left one PR, one commit and one crew comment.
To do it yourself while `start --live` is working on a case:

```bash
pkill -9 -f "dist/index.js (start|child)"
node dist/index.js start --live
```

![The crew resuming after a real kill on 2026-12-23, with 5 stages and 70 steps skipped](docs/images/resume.jpg)

How it avoids duplicates: [`docs/pull-the-plug.md`](docs/pull-the-plug.md).

## Run it on your own repos

You also need Docker, git, gitleaks, Tirion (signed in), a GitHub fine-grained token and a SonarQube Cloud token.

1. Describe your workspace and repos in [`nightcrawler.yml`](nightcrawler.yml).
2. Copy [`.env.example`](.env.example) to `.env` and fill in the variables it names. Give the GitHub token no
   Workflows and no Administration permission.
3. For the local SonarQube check, set `NC_SONAR_MCP_IMAGE` to a pinned `sonarsource/sonarqube-mcp` image.
4. Check the setup, then start:

```bash
node dist/index.js doctor
node dist/index.js start --live
```

`node dist/index.js report <workspace>` prints the morning report, and
`restart-from <workspace> <case> <stage>` runs a case again from a stage.

## Develop

```bash
npm test
npm run lint
npm run typecheck
```

Want to help? Read [`CONTRIBUTING.md`](CONTRIBUTING.md). Changes in each version are in [`CHANGELOG.md`](CHANGELOG.md).

## Honesty notes

- The recorded case in `replays/` is illustrative, not output from a real night. Replay mode writes its GitHub
  effects to a local file, never to GitHub. The kill, queue, checkpoints and journal in `plug-test` are real.
- In PR 1 the browser check passed before the fix too. It shows the app still works; the new test proves the fix.
- Night Bisect works on the recorded case but doesn't run on live cases yet.
- Restarting a case that already has a pull request can fail at the push, because the crew never force-pushes.
- Live runs don't record model spend yet, and the budgets in `nightcrawler.yml` are not enforced.

## Tools used

- **Tirion** (Sonar): the main coding tool for this repo, and the crew's Fixer.
- **Omega** (Future AGI): `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`.
- **SonarQube Cloud** and the SonarQube MCP Server: quality gates here and on the target.
- Other tools used: **Claude Code** (planning, docs, reviews, small fixes and the demo video, made with Remotion) and
  **ElevenLabs** (the voice in the video).

## Seeded breaks

Every break we put into the target fork on purpose is a real commit, listed here. Nothing else in the demo is staged.

| Target | Branch | Commit | What it breaks |
|---|---|---|---|
| [Kanhaiya76618/spring-petclinic-night](https://github.com/Kanhaiya76618/spring-petclinic-night) | `night-integration` | [`a4a22c5`](https://github.com/Kanhaiya76618/spring-petclinic-night/commit/a4a22c5) | `Owner.getPet(name)` matches case-sensitively after lowercasing the name, so pets like "Max" are no longer found (OwnerControllerTests) |

## License

Apache-2.0, see [`LICENSE`](LICENSE).
