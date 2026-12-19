---
name: tirion-worker
description: How the Fixer agent runs Sonar's Tirion coding agent headless as a supervised Omega worker, how to read its result JSON, how it checks its own code with the SonarQube MCP Server, and how to keep it safe. Use when writing or changing src/tools/tirion*, src/stages/change*, the Tirion settings file, or a Tirion prompt template.
---

# Tirion as the Fixer's worker

Sources: tirioncode.com/docs/automation, /reference/automate/headless, /reference/automate/machine-output,
/reference/extending/vortex (read 2026-12-18); /reference/extending/mcp, /reference/extending/skill-discovery,
/reference/models/local-and-offline (read 2026-12-19). Summary in `docs/research.md` §3 and §8.

## The command

```bash
tirion -C "$WORKTREE" --prompt - \
  --format result-json --result-file "$CASE_DIR/tirion-result.json" \
  --access workspace --prompt-permission-mode fail-on-ask \
  --shell-sandbox required --allow-network=deny \
  --timeout 900 --max-model-requests 40 \
  --mcp-config @"$CASE_DIR/tirion-mcp.json" \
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
- **No `--output-schema`.** Local models refuse it ("cannot honor a schema on a turn that offers
  tools"). We build the ChangeSet from `git diff --numstat` in the worktree instead.
- **Model:** a hosted model for the Fixer, set in the worker's settings TOML (`[provider_profiles.*]`,
  `[model_profiles.*]`, `[roles] build = "…"`). A local Ollama model also works and costs $0 in Tirion's
  accounting; Tirion's prompts start above 10k tokens, so give Ollama a large `num_ctx`.

## Running it under Omega (recipe 52)

```ts
import { SubagentSupervisor, FileSubagentSessionStore, LocalSandbox,
  createShellSubagentProfile } from "@future-agi/omega-core";

const tirion = createShellSubagentProfile({
  id: "tirion", name: "Tirion (Fixer)", command: "tirion",
  args: ["-C", worktree, "--prompt", "-", "--format", "result-json", "--result-file", resultFile,
         "--access", "workspace", "--prompt-permission-mode", "fail-on-ask",
         "--shell-sandbox", "required", "--allow-network=deny",
         "--timeout", "900", "--max-model-requests", "40",
         "--mcp-config", `@${mcpConfigFile}`, "--ephemeral"],
  env: { TIRION_SETTINGS_PATH: settingsPath },
  timeoutMs: 16 * 60_000,
});
const sandbox = new LocalSandbox({
  mode: "local", root: worktree, inheritEnv: false,
  secretEnv: [modelKeyEnvName, "SONARQUBE_TOKEN"], // read-only token for the SonarQube MCP Server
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
| ChangeSet | Not from Tirion: computed from `git diff --numstat <base>..HEAD` in the worktree, then checked by the guard |
| `usage.session` | Cost: add to the workspace's night ledger |
| `vortex` | Only for an organization with Vortex (paid): then `analysis.scope == "task_changes"` and `change_status == "clean"` is also required. Otherwise ignore it |
| `session_id` | Store it with the case for Replay |

Exit codes: `0` ok, `1` stopped short or failed, `2` bad command, `3` unknown name, `75` provider lost
(safe to rerun), `130` SIGINT, `143` SIGTERM or `--timeout`.

## Sonar in Tirion's loop (SonarQube MCP Server)

Sonar Vortex is a paid add-on (SonarQube Cloud Enterprise or annual Team plan), so we don't depend on it.
Tirion gets the **SonarQube MCP Server** in headless runs instead.

`tirion-mcp.json` is passed with `--mcp-config @file` (format: tirioncode.com/reference/extending/mcp).
It defines one stdio server, `sonarqube`, started as
`docker run --init -i --rm -e SONARQUBE_TOKEN -e SONARQUBE_ORG sonarsource/sonarqube-mcp:<pinned tag>`.

**Allowed tools:** read-only ones only:
- `analyze_code_snippet`: local analysis, Java included, no Vortex needed. It's marked deprecated
  upstream, so pin the image tag.
- `show_rule`.
- `search_sonar_issues_in_projects`.

Never allow `change_sonar_issue_status`, `change_security_hotspot_status`, `create_webhook` or
`toggle_automatic_analysis`.

**Rules:**
- Workspace access starts MCP calls at "ask", and under `fail-on-ask` any ask makes the whole run exit
  non-zero. So allow the server's tools with permission rules in the worker's settings TOML
  (`TIRION_SETTINGS_PATH`). MCP tools are named `mcp__<server>__<tool>`; deny wins over allow:
  ```toml
  [permissions]
  allow = ["MCP(mcp__sonarqube__*)"]
  deny  = ["MCP(mcp__sonarqube__change_*)", "MCP(mcp__sonarqube__create_*)",
           "MCP(mcp__sonarqube__toggle_*)", "MCP(mcp__sonarqube__delete_*)",
           "MCP(mcp__sonarqube__update_*)"]
  ```
  Checked on Tirion 0.5.0.983 with `tirion permissions check mcp --target mcp__sonarqube__<tool>`: reads
  are allowed, `change_security_hotspot_status` and `create_webhook` are denied. After pinning the server
  image, list its tools and confirm every write tool matches a deny pattern (a test).
- Don't use `--allow-tool` for this: it means "allow **only** matching tools", so it would hide the edit
  and shell tools too. `--deny-tool <pattern>` is a fine extra guard on the command line.
- A required server that fails to start makes the run exit `1`, so mark it optional: a Sonar outage must
  not stop a fix.
- `SONARQUBE_TOKEN` is a read-only user token, passed via `secretEnv`. A stdio MCP server runs outside
  Tirion's shell sandbox, which is why it gets nothing else.
- The prompt tells Tirion: "Before you finish, run `analyze_code_snippet` on each file you changed and
  fix any new issues." The Verifier still runs the same check itself (Gate 4); Tirion's word never counts.
- For an organization with Vortex, add the `TIRION_VORTEX_*` variables and also require
  `vortex.analysis.change_status == "clean"`.

## The task prompt (template)

Include, in this order: the case title and class; the plain-English "Why" with evidence lines; the
failing output (trimmed); the culprit commit diff if Night Bisect found one; the guard rules (never edit
existing tests or test config; at most 200 changed lines; don't touch forbidden paths; keep SonarQube
checks clean); what "done" means (build and the named tests pass); a short summary for the log (we
don't parse it). On a retry,
add the failing evidence from Verify (test output, Sonar issues with rule keys, eval reason).

## Caveats

- macOS: a workspace under `/tmp` or `/var` opens at `/private/...`. Keep worktrees under `work/` in the
  repo folder, or name files relative to the workspace.
- `AGENTS.md` in the **target** repo will be read by Tirion too. That is fine; our guard rules go in
  `--extra-instructions`.
- The guard re-checks the diff after every run, whatever Tirion reports.
- Skills: Tirion reads `.tirion/skills/` or `.agents/skills/` (from the workspace up to the git root),
  not `.claude/skills/`. Ours live in `.agents/skills/`.
- Inside a container that already isolates it, use `--shell-sandbox external` (report, unverified).
- Admission (recipe 53): run `omega delegated-work code-worker-admit` once on a trial task and keep the
  record in `docs/` as evidence that Tirion was admitted before it got real work.
