# Recorded cases (keyless replay)

`replays/<workspace>/<repo>/` holds one recorded case, so `run-now` and `plug-test --replay` work with no
API keys and no Docker:

| File | What it stands in for |
|---|---|
| `case.json` | The case (kind, title, fingerprint signature), the sandbox test runs and the Night Bisect probe results |
| `screen.json` | The Screen input (commits, changed files, dependencies, PR text) and recorded GitHub, gitleaks and OSV answers; Sentinel computes the verdict from it |
| `detective.json` | The Detective's model answer, served by Omega's `scriptedModel` from `@future-agi/omega-core/testing` |
| `tirion-result.json` | Tirion's `--format result-json` output (fields from `docs/research.md` §3) |
| `changeset.json` | The ChangeSet read from the worktree with `git diff --numstat` |

This is an illustrative recording for the M1 replay mode; it is not output from a real night. GitHub writes
in replay mode go to `state/replay-github/<ws>/effects.jsonl`, never to GitHub.
