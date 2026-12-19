---
name: pull-the-plug
description: The durability and no-duplicate rules behind the hackathon's pull-the-plug test - checkpoints, journaled activities, fingerprints, check-before-act, fast resume and the plug-test script. Use when adding any side effect, any new stage or sub-step, changing the supervisor or queue, or debugging a resume or a duplicate PR/comment.
---

# Pull the plug: never redo, never duplicate

The judges will `kill -9` NightCrawler mid-job and restart it. It must continue from the last saved
step, redo nothing finished, and create no duplicate PR, comment, push or merge.

## The four levels of saved progress

| Level | Construct | Key |
|---|---|---|
| Night | Omega schedule due state | `scheduleId::taskId::epochId` (epoch = due time) |
| Case | Omega work queue lease (`leaseVisibilityMs: 15000`, renewed every 5 s) | `(workspaceId, caseId)` |
| Stage | Omega workflow checkpoint, temp file + rename | `state/checkpoints/<ws>/<caseId>.json` |
| Sub-step | Omega journaled activity | hash(task, epoch, step, tenancy) |

## Checklist for every new side effect

1. It is an `activity` step in a `runOmegaDurableTaskEpoch`, never a bare `await`.
2. Its idempotency key is derived from `(workspaceId, caseId, action, attempt)`, never from time or randomness.
3. It has a **check-before-act** read for the "GitHub said yes, journal still says started" gap:
   - PR → list open PRs with head `nightcrawler/<caseId>`; reuse.
   - Issue/comment → search for `<!-- nightcrawler:<caseId>:<action> -->`; skip.
   - Push → remote branch SHA equals local commit? skip.
   - Merge into `night-integration` → head SHA already an ancestor? skip.
   - Label → already present? skip.
   - PR review → a review with `<!-- nightcrawler:<caseId>:review -->` already on this head SHA? skip;
     each finding has its own marker `<!-- nightcrawler:finding:<id> -->`, so a new push never repeats one.
   - Evidence push to `nightcrawler/evidence` → blob SHA already there? skip.
   - Witness journey and Sentinel checks: safe to re-run (disposable containers, same output paths),
     but still journaled so finished ones are replayed, not re-run.
4. It writes one JSONL line with `idempotentSkip: true|false` and `resumed: true|false`.
5. It has a test: run it, simulate the crash between the external call and the journal write, run it
   again, assert exactly one external effect.

## Fingerprints (case id)

`sha1(workspaceId + repo + kind + normalizedSignature).slice(0, 12)`, where the signature is:
compile → first error code + file path (no line numbers); tests → sorted failing test ids; upgrade →
`groupId:artifactId@from->to`; sonar → issue key; PR review → `pr:<n>:<headSha>`; repo bug → finding
fingerprint (`rule or pattern + file + normalized snippet`); security alert → `sec:<sha or coordinate>:<check>`.
Test: the same failure with shifted line numbers gives the same id.

## Fast resume after restart

- Worker ids are stable per host (`<host>-w1`…), recorded in `state/host.lock`.
- On start, the supervisor confirms the old pids are dead. Omega's queue only re-leases a case after
  its lease window ends (`lease()` picks `queued` items only; verified in `docs/research.md` §8), so the
  case comes back within one window (15 s). Show "Waiting for the old lease to expire (≤ 15 s)" so
  nobody thinks it's stuck.
- **Keyless replay for judges:** `npx nightcrawler plug-test --replay` runs the same kill-and-restart test
  with recorded model and Tirion results (`replays/`) and Omega's scripted models, so it needs no API keys
  and no Docker. It must print `duplicates: 0`.
- The worker loads the checkpoint, calls `runner.resume(...)`, and the journal replays finished
  activities. `planOmegaDurableTaskRecovery` names steps that started but never finished: run
  check-before-act for each, then take them over.
- Print, log, show in the UI and put in the report:
  `Resumed case <id> at <Stage> (stage <n> of 7). Skipped <k> finished stages and <m> finished steps.`
  The seven stages: trigger, screen, reproduce, investigate, change, verify, deliver.

## Stopping

- `nightcrawler stop` → `state/STOP` + a control request; workers finish the current sub-step, save, exit.
- `SIGTERM` does the same. `SIGKILL` must also be safe: that is the test.

## `npm run plug-test` (judges run this)

1. Start the crew on a fixture case in the demo workspace.
2. Wait until a named sub-step is running (default: Verify → `open-draft-pr`), by tailing the JSONL log.
3. `process.kill(-pgid, "SIGKILL")` on the whole process group. A real kill, not a simulation.
4. `nightcrawler start` again; wait for the case to finish (timeout 10 min).
5. Count side effects on GitHub (PRs by head branch, comments by marker, merges) and in the journal.
6. Print the resume line and `duplicates: 0`; exit non-zero on any duplicate or missing step.

Document the exact steps for judges in `docs/pull-the-plug.md`.
