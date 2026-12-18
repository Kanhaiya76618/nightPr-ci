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

## Tirion

- 2026-12-18: The headless contract (`--format result-json`, `exit_classification`, exit codes) is clear
  and complete. Worked well.
- 2026-12-18: No general `--model` flag for headless runs; the model has to come from a settings file or
  `--build-provider-profile`. A plain `--model` would make worker setups simpler.
- 2026-12-18: Skill discovery paths are on a reference page that isn't linked from the Skills guide.
- 2026-12-18: Not clear from the docs whether Vortex (SonarQube in the loop) works on a free SonarQube
  Cloud organization.

## SonarQube Cloud

- 2026-12-18: `sonarcloud.io/web_api` returned 403 to an automated reader, so endpoint response shapes
  had to be checked by calling the API.

## Future AGI (beyond Omega)

- 2026-12-18: `ai-evaluation` was renamed `agent-learning-kit`; old READMEs still show the old name.
  Custom LLM-as-judge is documented for Python, not TypeScript.
