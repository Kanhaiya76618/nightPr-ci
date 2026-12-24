# Contributing to NightCrawler

Bug reports, questions, docs fixes and code are all welcome. NightCrawler is a young project with one maintainer
([@Kanhaiya76618](https://github.com/Kanhaiya76618)), so for anything bigger than a small fix, please open an issue
first. That way nobody builds something that can't be merged.

## Set up

You need Node 22.18 or newer and git. You don't need Docker or any API key to develop or run the tests.

```bash
git clone https://github.com/Kanhaiya76618/nightPr-ci.git
cd nightPr-ci
npm ci
npm test
```

## Before you open a pull request

```bash
npm test             # all tests
npm run lint
npm run typecheck
npm run plug-test    # kills the crew mid-step and must print "duplicates: 0"
```

GitHub runs the same checks on every pull request.

## Where things are

| Folder | What is in it |
|---|---|
| `src/` | The crew: queue, workers, stages, guard, courier and API |
| `ui/` | The web UI (React) |
| `test/`, `ui/test/` | Tests (Vitest) |
| `replays/` | The recorded case that `plug-test` runs |
| `docs/` | [Design](docs/architecture.md), [threat model](docs/threat-model.md) and [what is built](docs/build-status.md) |

## Rules that matter here

- **Tests come with the change.** A bug fix needs a test that fails without it. Line coverage on `src/` stays at 80% or more.
- **Some actions must never exist.** No code may merge to `main`, approve a pull request, force-push or delete a branch.
- **Every side effect is journaled** with an idempotency key and checks before it acts. This is why a killed crew
  doesn't do anything twice.
- **Code and text from a target repo are untrusted.** Nothing from it runs before the Screen stage clears it.
- **Don't weaken the SonarQube gate** to get a green result. Fix the code.
- **Ask before adding a dependency.** GitHub Actions are pinned to full commit SHAs.

[`AGENTS.md`](AGENTS.md) has the full list, including the code style. Its rule about which coding tool to use was for
the hackathon and doesn't apply to contributors.

## Commits

Use small commits with a conventional prefix: `feat:`, `fix:`, `test:`, `docs:`, `refactor:`, `chore:` or `ci:`.

## Security problems

Don't put the details in a public issue. Open an issue that only says you found a security problem, and the maintainer
will arrange a private way to share it. Never post tokens, keys or the contents of `.env`.

## License

By contributing, you agree that your work is released under the [Apache-2.0 license](LICENSE).
