import {
  planOmegaDurableTaskRecovery,
  runOmegaDurableTaskEpoch,
  type JsonValue,
  type OmegaDurableTaskStepDefinition,
} from "@future-agi/omega-core";
import { STAGE_EPOCH_ID } from "../constants.js";
import type { StageName } from "../schemas/case.js";
import { STAGE_AGENT, type CaseContext } from "./context.js";

/** One sub-step of a stage: an `activity` (side effect, journaled, replayed) or a `compute` (re-run). */
export interface StageStep {
  readonly id: string;
  readonly kind: "activity" | "compute";
  readonly run: (step: {
    readonly idempotencyKey: string;
    readonly prior: Readonly<Record<string, JsonValue>>;
  }) => Promise<JsonValue> | JsonValue;
}

export interface StageEpoch {
  readonly results: Readonly<Record<string, JsonValue>>;
  readonly steps: number;
  readonly replayed: number;
}

/** Journal task id of a stage. The workspace is also in the epoch's tenancy, so keys never collide. */
export function stageTaskId(workspaceId: string, caseId: string, stage: StageName): string {
  return `${workspaceId}/${caseId}/${stage}`;
}

/**
 * Run a stage's sub-steps as one Omega durable task epoch on the shared journal. Finished activities are
 * replayed from the journal. An activity journaled `started` but never finished (the process died inside it)
 * is taken over: every activity handler does its own check-before-act, so running it again is safe.
 */
export interface StageEpochOptions {
  /** Appended to the stage's journal task id (Night Bisect: `bisect`). */
  readonly taskSuffix?: string;
  /** Journal epoch (default `attempt-1`); bisect uses one epoch per probe. */
  readonly epochId?: string;
  /**
   * Runs once, before the epoch, when steps are about to be taken over (a crash left them `started`). Its
   * throw fails the stage without journaling the steps as failed, so a later attempt can take them over.
   */
  readonly onTakeover?: (stepIds: readonly string[]) => Promise<void>;
}

export async function runStageEpoch(
  ctx: CaseContext,
  stage: StageName,
  steps: readonly StageStep[],
  options: StageEpochOptions = {},
): Promise<StageEpoch> {
  const { workspaceId, caseId } = ctx.payload;
  const base = stageTaskId(workspaceId, caseId, stage);
  const taskId = options.taskSuffix === undefined ? base : `${base}/${options.taskSuffix}`;
  const epochId = options.epochId ?? STAGE_EPOCH_ID;
  const tenancy = { workspaceId };
  const agent = STAGE_AGENT[stage];
  const plan = await planOmegaDurableTaskRecovery({
    taskId,
    epochId,
    journal: ctx.journal,
    tenancy,
    expectedStepIds: steps.map((s) => s.id),
  });
  if (plan.failedStepIds.length > 0) {
    throw new Error(`stage ${stage} has failed steps (${plan.failedStepIds.join(", ")}); it needs a new attempt`);
  }
  for (const step of plan.startedStepIds) {
    ctx.log.write({
      caseId, agent, stage, step, event: "step.takeover", resumed: true,
      detail: "started before the crash and never finished; check-before-act decides whether to act",
    });
  }
  if (plan.startedStepIds.length > 0 && options.onTakeover !== undefined) {
    await options.onTakeover(plan.startedStepIds);
  }
  const receipt = await runOmegaDurableTaskEpoch({
    taskId,
    epochId,
    journal: ctx.journal,
    tenancy,
    takeOverStepIds: plan.startedStepIds,
    steps: steps.map((s) => toDefinition(ctx, stage, s)),
  });
  const results = collectResults(ctx, stage, receipt.steps);
  if (receipt.status !== "succeeded") {
    const failed = receipt.steps.find((s) => s.status === "failed");
    throw new Error(`stage ${stage} step ${failed?.stepId ?? "?"} failed: ${failed?.error ?? receipt.summary}`);
  }
  return { results, steps: receipt.counts.total, replayed: receipt.counts.replayed };
}

/** Each step's result by id; replayed steps get a `step.replayed` log line. */
function collectResults(
  ctx: CaseContext,
  stage: StageName,
  steps: readonly { stepId: string; result?: JsonValue; replayed: boolean }[],
): Record<string, JsonValue> {
  const results: Record<string, JsonValue> = {};
  for (const r of steps) {
    if (r.result !== undefined) {
      results[r.stepId] = r.result;
    }
    if (r.replayed) {
      ctx.log.write({
        caseId: ctx.payload.caseId, agent: STAGE_AGENT[stage], stage, step: r.stepId, event: "step.replayed",
        idempotentSkip: true, resumed: ctx.resumed, detail: "finished before; replayed from the journal, not run again",
      });
    }
  }
  return results;
}

function toDefinition(ctx: CaseContext, stage: StageName, step: StageStep): OmegaDurableTaskStepDefinition {
  const { caseId } = ctx.payload;
  const agent = STAGE_AGENT[stage];
  return {
    stepId: step.id,
    stepKind: step.kind,
    handler: async ({ idempotencyKey, priorResults }) => {
      ctx.log.write({ caseId, agent, stage, step: step.id, event: "step.started", resumed: ctx.resumed });
      const result = await step.run({ idempotencyKey, prior: priorResults });
      ctx.log.write({
        caseId, agent, stage, step: step.id, event: "step.finished", resumed: ctx.resumed,
        idempotentSkip: isSkip(result), detail: summarize(result),
      });
      return { result };
    },
  };
}

/** Activities that found their effect already done (check-before-act) return `{ idempotentSkip: true }`. */
export function isSkip(result: JsonValue): boolean {
  return typeof result === "object" && result !== null && !Array.isArray(result) && result["idempotentSkip"] === true;
}

function summarize(result: JsonValue): string {
  const text = JSON.stringify(result);
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
}
