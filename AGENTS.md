# AGENTS.md: rules for every coding agent in this repo

Tirion reads this file automatically. Claude Code reads it through `CLAUDE.md`. Keep it short:
details live in the files linked below.

## Read first

1. [`SPEC.md`](SPEC.md): what we build and the hackathon rules.
2. [`docs/architecture.md`](docs/architecture.md): the design (processes, crew, pipeline, durability, multi-tenancy).
3. [`docs/research.md`](docs/research.md): **verified** Omega, Tirion, SonarQube and Future AGI names. Don't use an API name that isn't there without checking the Omega repo first.
4. Skills in `.claude/skills/` (same `SKILL.md` format Tirion uses): `omega-core`, `nightcrawler-omega`,
   `tirion-worker`, `sonarqube-gate`, `pull-the-plug`, `guard-layer`, `multi-tenant`, `morning-report`.

## Hard rules

- **Tirion is the main coding tool** (hackathon rule). Claude Code plans, writes docs and reviews, and is listed in the README under "Other tools used".
- **Omega packages:** `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`, CLI `@future-agi/omega`. **Never install anything from the `@omega` npm scope.** Cookbook files import `@omega/core`; write `@future-agi/omega-core`.
- **SonarQube gate on `main` stays green without weakening it.** No edits to the quality gate, `sonar.exclusions`, coverage exclusions or rule settings to get green. Fix the code.
- **Commits:** small, conventional (`feat:`, `fix:`, `test:`, `docs:`, `refactor:`, `chore:`, `ci:`). A Sonar fix names the rule: `fix(typescript:S1192): …`. Never squash history.
- **Secrets:** never commit, read or log `.env`, `*.pem`, `*.key`, `**/secrets/**`. Ship `.env.example`.
- **Target fork:** never touch its default branch; never edit its existing tests; only branches `nightcrawler/*` and `night-integration`.
- **No code path** for merge-to-main, approve, force-push or branch deletion. Ever.
- **Multi-tenant from day 1:** every record, file path, queue item, journal key and log line carries `workspaceId`. API queries take it from the session, never from the request body.
- **Agents never block on a person.** Anything that needs a human goes to the report's "Needs you".
- **Honesty:** no faked logs, no staged demos. Any break seeded into the target fork is a real commit, listed in the README.

## Code conventions

- TypeScript strict, ESM, Node 22.18+. Zod for every boundary (config, handoffs, API input, Tirion output).
- Immutable data: return new objects; no in-place mutation of shared state.
- Files 200–400 lines, 800 max. Functions under 50 lines. No nesting deeper than 4.
- Errors handled explicitly; never swallow. User-facing messages are plain; details go to the log.
- No `console.log` in `src/`: use the structured logger that writes the JSONL night log.
- Constants for every limit (diff cap, budgets, timeouts, lease times).
- Every Omega agent step sets `tools: []` or an explicit list.
- Every side effect is a journaled activity with an idempotency key **and** check-before-act.

## Tests

- Vitest. Write the test first for guard rules, fingerprints, idempotency, resume, tenancy isolation and fairness.
- 80% line coverage on `src/` (it also feeds the Sonar gate).
- Use Omega's scripted models (`@future-agi/omega-core/testing`) so tests need no API key.
- A real `kill -9` test (`npm run plug-test`) must print `duplicates: 0`.

## Commands (once M1 exists)

```bash
npm run build        # tsc
npm test             # vitest
npm run lint         # eslint
npm run plug-test    # real SIGKILL mid-step, restart, count duplicates
npx nightcrawler start | stop | run-now <ws> <repo> | restart-from <case> <stage> | replay <case>
```
