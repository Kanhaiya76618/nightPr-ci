---
name: nightcrawler-omega
description: How NightCrawler uses Omega, with verified API names and the pattern for each job. Use when writing or reviewing any code under src/workflow, src/queue, src/schedule, src/stages, src/crew or src/guard, or whenever you are about to import from @future-agi/omega-core.
---

# NightCrawler on Omega

Verified against Omega v1.5.0 (commit `2ea32f6`). The full table with sources is in
`docs/research.md` §2. Import from `@future-agi/omega-core`, never `@omega/core`.

## Which Omega construct for which job

| Job | Use | Don't use |
|---|---|---|
| The seven stages of one case | `defineWorkflow` + `AgentWorkflowRunner` with our own checkpoint saver, `.resume()` after a crash | One long `DurableRunController` run (resumes only after the latest tool turn) |
| A side effect inside a stage (test run, push, PR, comment, merge, bisect probe) | `runOmegaDurableTaskEpoch` activity on `SqliteOmegaDurableTaskJournalStore` | A plain `await` (re-runs after a crash) |
| Queue of cases across workspaces | `createWorkQueue` + `createWorkQueueSqliteEventStore` | An in-memory array, Redis, BullMQ |
| "Is tonight due for this workspace?" | `omegaDurableTaskScheduleDueState(schedule, now)` | `setInterval` with our own date maths |
| Running Tirion | `SubagentSupervisor` + `createShellSubagentProfile` + `FileSubagentSessionStore` + `LocalSandbox` | Raw `child_process.spawn` |
| Builds and tests | `DockerSandbox` with `network: "none"` | Host shell |
| Allow/deny each tool call | `composePreActionAuthorizers` + `createDefaultDenyPreActionAuthorizer` | `if` checks scattered in tools |
| Record every allow/deny | `createSyscallTable`, `capabilitySet`, `FileOmegaAuditLogStore` | Plain log lines |
| Dollar caps on Omega model calls | `createSpendBudgetLedger` + `createSpendBudgetedModelProvider` | Counting tokens by hand |
| "Promote this fix?" | `createOmegaEvidenceProofReceipt` + `createPromotionLedger` + `decidePromotion` | A boolean in a JSON file |
| Traces | Env vars `FI_API_KEY`, `FI_SECRET_KEY`, `OMEGA_FI_CAPTURE_CONTENT=true`, `FI_PROJECT_NAME` | Hand-written spans for Omega runs |
| Tests with no API key | `scriptedModel`, `liveOrScripted` from `@future-agi/omega-core/testing` | Real model calls in unit tests |
| Historian lessons | `@future-agi/omega-memory`: `FileMemoryStore` + `createTenantScopedMemoryStore` + `createProvenanceStampingMemoryStore` + `createExplainableMemoryStore`, `createMemoryWriteGate`, `metadata.expiresAt` (recipes 22, 25, 29, 32, 33) | A prompt file of rules |
| Witness browser | `@future-agi/omega-browser-tools-provider` (`createGovernedBrowserAgent` with `allowedOrigins`), `createRecordingBrowserSessionProvider` + `createAgentBrowserJsonlStateStore` | An unrecorded Playwright script with open network |
| Prompt-injection flags | `screenBrowserContent(text)` from core | Our own regex list |
| Admitting Tirion as a worker | `@future-agi/omega-code-worker-adapter` manifest + `omega delegated-work code-worker-admit` | Skipping admission |

## Pattern: the case workflow and its saver (recipe 39)

```ts
import { AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry,
  defineWorkflow, inputStep, toolStep, agentStep, outputStep } from "@future-agi/omega-core";
import { renameSync, writeFileSync, readFileSync } from "node:fs";

export function caseWorkflow(detective: AgentSpec) {
  return defineWorkflow({
    id: "case-pipeline",
    name: "NightCrawler case",
    steps: [
      inputStep(),
      toolStep("trigger", "nc_trigger", { arguments: { caseId: "{{input.caseId}}" } }),
      toolStep("reproduce", "nc_reproduce", { arguments: { caseId: "{{input.caseId}}" } }),
      agentStep("investigate", detective, { input: "Diagnose case {{input.caseId}}: {{nodes.reproduce.content.summary}}" }),
      toolStep("change", "nc_change", { arguments: { caseId: "{{input.caseId}}" } }),
      toolStep("verify", "nc_verify", { arguments: { caseId: "{{input.caseId}}" } }),
      toolStep("deliver", "nc_deliver", { arguments: { caseId: "{{input.caseId}}" } }),
      outputStep("final", { inputFrom: "nodes.deliver.content" }),
    ],
    // add `edges` with conditions for skips and the single verify -> change retry
  }).workflow;
}

// Write-through saver: the runner awaits onEvent before the next superstep.
export const checkpointSaver = (file: string) => (event: { kind: string; workflowRunId: string; checkpoint: unknown }) => {
  if (event.kind !== "workflow.checkpointed") return;
  writeFileSync(`${file}.tmp`, JSON.stringify({ workflowRunId: event.workflowRunId, checkpoint: event.checkpoint }));
  renameSync(`${file}.tmp`, file); // a kill mid-write leaves the previous checkpoint whole
};

// Resume: same workflow ids, same tools and models.
const { checkpoint } = JSON.parse(readFileSync(file, "utf8"));
await runner.resume(caseWorkflow(detective), { input: checkpoint.state.input }, { checkpoint });
```

Rules: the agent spec for Detective sets `tools: [...]` explicitly (no `tools` key = every tool). The
step running at the crash runs again, which is why its insides are journaled (next pattern). Steps in
one superstep are checkpointed together, so never fan out side effects in one superstep. Never put a
secret in a step input or output: checkpoints are plain text.

## Pattern: journaled side effects inside a stage (recipe 42)

```ts
import { runOmegaDurableTaskEpoch, planOmegaDurableTaskRecovery,
  SqliteOmegaDurableTaskJournalStore, type OmegaDurableTaskStepDefinition } from "@future-agi/omega-core";

const journal = await SqliteOmegaDurableTaskJournalStore.open("state/journal.sqlite");

const steps: OmegaDurableTaskStepDefinition[] = [
  { stepId: "test-run-1", stepKind: "activity", handler: () => ({ result: runTestsInDocker(1) }) },
  { stepId: "open-draft-pr", stepKind: "activity",
    handler: async ({ idempotencyKey }) => ({ result: await github.openDraftPRIdempotent(caseId, idempotencyKey) }) },
  { stepId: "summary", stepKind: "compute", handler: ({ priorResults }) => ({ result: summarize(priorResults) }) },
];

await runOmegaDurableTaskEpoch({ taskId: `verify-${caseId}`, epochId: "attempt-1", steps, journal,
  /* include the workspace in the tenancy the epoch names, so keys never collide across workspaces */ });
```

- `activity` = side effect; once `succeeded` it is replayed from the journal, never called again.
- `compute` = re-runs; must be deterministic from `priorResults`.
- After a crash, `planOmegaDurableTaskRecovery` lists `unsafeStartedStepIds`: steps that started but
  never finished. Run **check-before-act** for those (see the `pull-the-plug` skill), then pass them as
  `takeOverStepIds`.
- Bisect: one activity per probe (`bisect-probe-<n>`), each in its own epoch if the probe count is not
  known up front.
- Confirm the exact field for the workspace (`tenancy`) in `docs/.../durable-runs-options.md` before
  first use, and note it in `docs/research.md`.

## Pattern: the fair queue (recipe 43)

```ts
import { createWorkQueue, createWorkQueueSqliteEventStore } from "@future-agi/omega-core";

const queue = createWorkQueue({
  eventStore: createWorkQueueSqliteEventStore(/* state/queue.sqlite; check the factory's args */),
  tenantWeights: { "petclinic-team": 1, "crew-self": 1 },
  leaseVisibilityMs: 60_000,
});

queue.enqueue({ tenantId: ws, idempotencyKey: caseId, kind: "case", priority, payload: { caseId } });
const lease = queue.lease(workerId, { tenantId: eligibleWs }); // only workspaces under their cap
// heartbeat: queue.renewLease(lease.leaseId) every ~20 s while working
queue.complete(lease.leaseId); // or queue.fail(lease.leaseId, reason, { retryInMs: 30_000 })
```

`queue.expireLeases(...)` only sweeps leases whose window has already passed (source: `queue.ts:613`), so
it can't take a live lease back early. Use `leaseVisibilityMs: 15000` with `renewLease` every 5 s: a killed
case is leased again within about 15 s. The log says it's waiting, so it doesn't look stuck
(`docs/research.md` §8).

## Pattern: nightly schedule (recipe 41)

`omegaDurableTaskScheduleDueState(schedule, now)` returns whether tonight is due and the epoch. The epoch
is the **due time**, so cron firing twice names the same night. Enqueue the night's scan with the
schedule run key as the idempotency key. Move `lastRunAt` only after the night succeeds.

## Before you add any other Omega API

1. Find it in `docs/research.md` §2. If absent: find the cookbook recipe and `packages/core/src` export
   in github.com/future-agi/omega.
2. Add a row to `docs/research.md` with the source.
3. Add any friction to `docs/feedback-notes.md`.
