# Pull the plug: steps for judges

One command, no API keys, no Docker:

```bash
npm ci
npm run plug-test        # = npm run build && node dist/index.js plug-test --replay
```

It ends with `duplicates: 0` and exit code 0, or it fails with the problems it found.

## What it does

1. Makes a fresh state folder `.nightcrawler/plug-test-<time>/` and writes a `run-now` request for the
   recorded case in `replays/petclinic-team/petclinic-night/`.
2. Starts the crew (`nightcrawler start`: supervisor, api, scheduler, 2 workers) in its own process group.
3. Tails the night log until the case is in **Verify → `open-draft-pr`** and the (replay) GitHub has
   **accepted the PR** while the journal entry still says `started`. That is the worst moment to die.
4. Sends a real `SIGKILL` to the whole process group (`process.kill(-pgid, "SIGKILL")`).
5. Starts the crew again. The supervisor prints
   `waiting for the old lease to expire (<= 15 s)`: Omega's queue gives the dead worker's case back only
   when its 15 s lease window ends.
6. A worker leases the case, loads `state/checkpoints/<ws>/<case>.json`, and Omega's
   `AgentWorkflowRunner.resume` starts at Verify. Finished stages are not run; finished activities in
   Verify (tests ×3, push) are replayed from `state/journal.sqlite`; `open-draft-pr`, which was journaled
   `started`, is taken over, and its check-before-act finds the PR already open and reuses it.
7. It prints the resume line, for example
   `Resumed case 3523ccf763b4 at Verify (stage 6 of 7). Skipped 5 finished stages and 22 finished steps.`
8. It counts side effects (push, PR, PR body update, comment, label, merge: exactly one each) and journal steps that succeeded
   more than once, then prints `duplicates: <n>`.

## With the real DockerSandbox (`--docker`)

```bash
npm run plug-test:docker   # = npm run build && node dist/index.js plug-test --replay --docker
```

Runs the scenario above, then a second one in `.nightcrawler/plug-test-<time>-docker/`: Reproduce's test
runs go through Omega's real `DockerSandbox` (network none, `sleep` in `alpine:3.20`, or
`NC_PLUG_SANDBOX_IMAGE`). The crew is SIGKILLed while `test-run-1`'s container runs and Omega's source-root
lease is held. On restart, the takeover of `test-run-1` finds the lease's owner dead on this host (checked
against `state/cases/<ws>/<case>/sandbox-owner.json`), removes that worker's leftover container, clears the
lease, and reruns the step. It fails if a lease or container is left behind, if the night log has no
`sandbox.recovered` line, or on any duplicate. A lease whose owner is alive is never cleared. Needs Docker.

## Where to look afterwards

| File | What it shows |
|---|---|
| `runs/petclinic-team/<night>.jsonl` | Every stage, step, replay, takeover, GitHub effect and narration line |
| `runs/_host/<night>.jsonl` | Supervisor, restarts and the lease wait |
| `state/replay-github/petclinic-team/effects.jsonl` | Every side effect the replay GitHub accepted |
| `state/checkpoints/petclinic-team/<case>.json` | The workflow checkpoint |
| `start-1.log`, `start-2.log` | Console output of each start |

```bash
jq -c 'select(.resumed or .idempotentSkip)' .nightcrawler/plug-test-*/runs/petclinic-team/*.jsonl
```

## Why it cannot duplicate

See `SPEC.md` §7 and `docs/architecture.md` §6: the case id is a fingerprint (queue dedupe), each stage is a
checkpoint (temp file + fsync + rename), each side effect is a journaled Omega activity whose tenancy
names the workspace, and each GitHub write is preceded by a read (check-before-act).

Replay mode stands in for GitHub, Docker and Tirion with recorded results; the kill, restart, queue,
checkpoints and journal are all real.

## Live, against real GitHub

On 2026-12-22 the whole crew was killed with `SIGKILL` while Verify was inside its SonarQube check on case
`08f45ca93452`. It resumed at Verify, skipped 26 finished steps, repeated only the interrupted check, and left one PR,
one commit and one crew comment ([PR 4](https://github.com/Kanhaiya76618/spring-petclinic-night/pull/4)). An earlier
kill that day hit only the supervisor and left its workers running; since commit `0a276cb` they exit with it
(`test/supervisor-killed.test.ts`).
