---
name: multi-tenant
description: Rules for serving many workspaces (teams) at once without leaks or lag - workspaceId everywhere, isolation, weighted fair queue, per-workspace caps, a read-only API with SSE, rate limits and load testing. Use when adding a table, file path, API route, queue call, SSE stream, secret, or anything that could be shared between workspaces, or when the UI feels slow.
---

# Many workspaces, no leaks, no lag

A **workspace** is a tenant: a team or a person with members, repos, budgets, secrets and a schedule.
Roles: `owner` (configure), `operator` (run, stop, restart, replay), `viewer` (read).

## Rule 1: `workspaceId` everywhere

| Thing | Shape |
|---|---|
| SQLite rows | `workspace_id TEXT NOT NULL`, first column of every index |
| Files | `state/checkpoints/<ws>/`, `work/<ws>/`, `cache/<ws>/`, `runs/<ws>/`, `reports/<ws>/`, `replays/<ws>/`, `state/audit/<ws>.ledger`, `state/memory/<ws>/`, `state/browser/<ws>/`, `state/sentinel/<ws>/`, `evidence/<ws>/` |
| Memory | Omega memory records with scope `workspace` and `workspaceId = ws`; agents read only through `createTenantScopedMemoryStore(store, { workspaceId })` |
| Queue items | `tenantId: ws` |
| Journal keys | the workspace in the epoch's tenancy |
| Case id | fingerprint includes `ws` |
| Traces | `FI_PROJECT_NAME=nightcrawler-<ws>` |
| Log lines | `ws` field |

API handlers take `ws` from the authenticated session and check membership, **never** from the body or
query string alone. A test proves that a member of workspace A gets 404 for any id of workspace B.

## Rule 2: isolation

- Secrets: per workspace, encrypted at rest (AES-256-GCM, master key from env `NC_MASTER_KEY`), handed
  only to the process and the call that needs them. Settings pages show secret **names**, never values.
- Compute: one Docker container per build/test run: `--network none`, `--cpus`, `--memory`,
  `--pids-limit 512`, read-only root + tmpfs, wall-clock timeout.
- Money: one spend ledger per workspace per night.
- Disk: per-workspace quota for worktrees, caches and replays; prune after Deliver.

## Rule 3: fairness

- Omega's work queue leases by priority, then the workspace with the fewest leases for its weight, then
  the oldest item. Weights come from `nightcrawler.yml`.
- Per-workspace concurrency cap (default 2): a worker only leases with `lease(workerId, { tenantId })`
  for workspaces under their cap. Count active leases per workspace from the queue, not from memory.
- Priorities: P0 default branch red, P1 failing PR, P2 branch failure, P3 dependency upgrade, P4 Sonar improvement.
- Backpressure: at most 50 open cases per workspace per night; the rest are counted in the report.
- Chromium is the heaviest resource: a host-wide `browserSlots` semaphore (default 2), leased fairly
  per workspace like cases. Live-view frames go to disk; SSE carries only frame URLs, so viewers never
  slow a run.

## Rule 4: the API never does heavy work

- The API process reads the projected read model in `state/nc.sqlite` (WAL, indexed on
  `(workspace_id, night, status)`) and writes only small control-request rows. No git, Docker, Tirion,
  model or GitHub write calls in the API.
- SSE: one stream per tab, server-side fan-out by event row id, `Last-Event-ID` resume, 15 s heartbeat,
  per-client buffer cap (slow client gets a `reload` event, not an unbounded queue).
- Pagination on every list. No unbounded queries.
- Targets: p95 < 100 ms with 8 busy workers; live log delay < 1 s.

## Rule 5: outside services

- GitHub: token bucket per token (5,000/h), ETag conditional GETs, webhooks over polling.
- SonarQube: exponential backoff, minutes on 429.
- Model providers: per-workspace spend ledger; refuse a new Fixer run that the ledger can't cover.

## Load test (M4)

3 workspaces × 10 cases, 4 workers, `autocannon` (or k6) against `/api/ws/:ws/cases` and the SSE
endpoint. Pass = p95 < 100 ms, no errors, and served-case counts per workspace within ±1 of their
weights. Commit the results to `docs/load-test.md`.

## Scaling later (not now)

Postgres event store for the queue (Omega ships one), domain tables in Postgres, workers on several
hosts, and Omega tenant leases (recipe 73) so one host owns a workspace at a time.
