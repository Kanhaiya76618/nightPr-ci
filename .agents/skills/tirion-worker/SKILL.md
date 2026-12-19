---
name: tirion-worker
description: How the Fixer agent runs Sonar's Tirion coding agent headless as a supervised Omega worker, how to read its result JSON and Vortex (SonarQube) analysis, and how to keep it safe. Use when writing or changing src/tools/tirion*, src/stages/change*, the Tirion settings file, or a Tirion prompt template.
---

# Tirion as the Fixer's worker

Sources: tirioncode.com/docs/automation, /reference/automate/headless, /reference/automate/machine-output,
/reference/extending/vortex (read 2026-12-18). Summary in `docs/research.md` §3.

## The command

```bash
tirion -C "$WORKTREE" --prompt - \
  --format result-json --result-file "$CASE_DIR/tirion-result.json" \
  --access workspace --prompt-permission-mode fail-on-ask \
  --shell-sandbox required --allow-network=deny \
  --timeout 900 --max-model-requests 40 \
  --output-schema @schemas/changeset.schema.json \
  --extra-instructions "$(cat "$CASE_DIR/guard-rules.md")" --ephemeral
```

- `--prompt -` reads the task from stdin; Omega's `SubagentSupervisor` writes the task there.
- `--access workspace`: edits, shell, git, build and test inside the worktree without asking.
- `--prompt-permission-mode fail-on-ask`: anything that would need a person fails the run (exit `1`,
  `exit_classification: permission_fail`). Agents never block.
- `--shell-sandbox required`: never run a command unconfined.
- `--allow-network=deny`: the fix needs no network; dependencies are already cached.
- Always set `--timeout`; without it a run can go for up to an hour.
- Set `--access` explicitly: first-run setup can make a different default on another machine.
- No general `--model` flag: pick the model in the settings file the worker uses (`TIRION_SETTINGS_PATH`)
  with `[model_profiles.*]` and `[roles]`, or `--build-provider-profile` / `--build-base-model`.

## Running it under Omega (recipe 52)

```ts
import { SubagentSupervisor, FileSubagentSessionStore, LocalSandbox,
  createShellSubagentProfile } from "@future-agi/omega-core";

const tirion = createShellSubagentProfile({
  id: "tirion", name: "Tirion (Fixer)", command: "tirion",
  args: ["-C", worktree, "--prompt", "-", "--format", "result-json", "--result-file", resultFile,
         "--access", "workspace", "--prompt-permission-mode", "fail-on-ask",
         "--shell-sandbox", "required", "--allow-network=deny",
         "--timeout", "900", "--max-model-requests", "40", "--ephemeral"],
  env: { TIRION_SETTINGS_PATH: settingsPath, TIRION_VORTEX_CLOUD: "eu" },
  timeoutMs: 16 * 60_000,
});
const sandbox = new LocalSandbox({
  mode: "local", root: worktree, inheritEnv: false,
  secretEnv: [modelKeyEnvName, "TIRION_VORTEX_TOKEN", "TIRION_VORTEX_ORGANIZATION", "TIRION_VORTEX_PROJECT"],
  confineShell: "auto", extraWritablePaths: [tirionHome],
});
const supervisor = new SubagentSupervisor({ store: new FileSubagentSessionStore(`state/subagents/${ws}/sessions.json`) });
const session = await supervisor.start({ task, profile: tirion, sandbox });
const done = await supervisor.wait(session.id); // succeeded | failed | timed_out | cancelled
```

`inheritEnv: false` keeps our GitHub, SonarQube admin and other workspaces' keys away from Tirion.

## Reading the result

Parse `tirion-result.json` with Zod. Decide on these fields, not only the exit code:

| Field | Use |
|---|---|
| `exit_classification` | `success` → continue. `permission_fail`, `budget_cap`, `structured_output_invalid`, `failure` → park with reason. `connection_lost` (exit `75`) → one safe rerun |
| `outcome.status` | `completed`, `incomplete`, `failed`, `cancelled` |
| `structured_output` | The ChangeSet (files touched, summary, tests added) matching our schema |
| `usage.session` | Cost: add to the workspace's night ledger |
| `vortex.analysis` | `scope == "task_changes"` and `change_status == "clean"` is gate 3. Other values: `findings`, `partial`, `stale`, `failed`, `not_run` |
| `session_id` | Store it with the case for Replay |

Exit codes: `0` ok, `1` stopped short or failed, `2` bad command, `3` unknown name, `75` provider lost
(safe to rerun), `130` SIGINT, `143` SIGTERM or `--timeout`.

## Vortex (SonarQube inside Tirion)

- One-time setup: `printf '%s' "$SONAR_TOKEN" | tirion vortex setup --cloud eu --organization <org> --project <key>`,
  then `tirion vortex status` (exit 0 = ready).
- Headless env overrides: `TIRION_VORTEX_TOKEN`, `TIRION_VORTEX_CLOUD`, `TIRION_VORTEX_ORGANIZATION`,
  `TIRION_VORTEX_PROJECT`, `TIRION_VORTEX_PROJECT_ROOT`. Missing values mean the run continues
  **without** Vortex, so the Verifier must check `vortex.phase` and refuse to count gate 3 as passed.
- Availability on a free SonarQube Cloud org is unverified (open question Q1). If it's unavailable,
  say so in the README and the report.

## The task prompt (template)

Include, in this order: the case title and class; the plain-English "Why" with evidence lines; the
failing output (trimmed); the culprit commit diff if Night Bisect found one; the guard rules (never edit
existing tests or test config; at most 200 changed lines; don't touch forbidden paths; keep SonarQube
checks clean); what "done" means (build and the named tests pass); the ChangeSet schema. On a retry,
add the failing evidence from Verify (test output, Sonar issues with rule keys, eval reason).

## Caveats

- macOS: a workspace under `/tmp` or `/var` opens at `/private/...`. Keep worktrees under `work/` in the
  repo folder, or name files relative to the workspace.
- `AGENTS.md` in the **target** repo will be read by Tirion too. That is fine; our guard rules go in
  `--extra-instructions`.
- The guard re-checks the diff after every run, whatever Tirion reports.
- Admission (recipe 53): run `omega delegated-work code-worker-admit` once on a trial task and keep the
  record in `docs/` as evidence that Tirion was admitted before it got real work.
