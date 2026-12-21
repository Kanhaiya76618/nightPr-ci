import {
  omegaDurableTaskStepIdempotencyKey,
  planOmegaDurableTaskRecovery,
  runOmegaDurableTaskEpoch,
  type JsonValue,
  type OmegaDurableTaskStepDefinition,
} from "@future-agi/omega-core";
import { STAGE_EPOCH_ID } from "../constants.js";
import { STAGES, type StageName } from "../schemas/case.js";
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
  /** The journal epoch this attempt of the stage ran in (`attempt-1`, `attempt-1~2`, `attempt-1@restart-1`, ...). */
  readonly epochId?: string;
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
): Promise<StageEpoch & { readonly epochId: string }> {
  const { workspaceId, caseId } = ctx.payload;
  const base = stageTaskId(workspaceId, caseId, stage);
  const taskId = options.taskSuffix === undefined ? base : `${base}/${options.taskSuffix}`;
  const keyEpoch = options.epochId ?? STAGE_EPOCH_ID;
  const baseEpoch = baseEpochOf(ctx, stage, keyEpoch);
  const tenancy = { workspaceId };
  const agent = STAGE_AGENT[stage];
  const { epochId, plan, earlier } = await currentGeneration(ctx, taskId, baseEpoch, steps.map((s) => s.id));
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
    steps: steps.map((s) => toDefinition(ctx, stage, s, {
      key: omegaDurableTaskStepIdempotencyKey({ taskId, epochId: keyEpoch, stepId: s.id, tenancy }),
      ...(earlier.succeeded.has(s.id) ? { carried: earlier.succeeded.get(s.id) } : {}),
      retried: earlier.failed.has(s.id),
    })),
  });
  const results = collectResults(ctx, stage, receipt.steps);
  if (receipt.status !== "succeeded") {
    const failed = receipt.steps.find((s) => s.status === "failed");
    throw new Error(`stage ${stage} step ${failed?.stepId ?? "?"} failed: ${failed?.error ?? receipt.summary}`);
  }
  return { epochId, results, steps: receipt.counts.total, replayed: receipt.counts.replayed };
}

/** A restart from this stage or an earlier one: a fresh epoch family, so every step runs again (keys unchanged). */
function baseEpochOf(ctx: CaseContext, stage: StageName, keyEpoch: string): string {
  const restart = ctx.payload.restart;
  const restarted = restart !== undefined && STAGES.indexOf(stage) >= STAGES.indexOf(restart.fromStage);
  return restarted ? `${keyEpoch}@restart-${restart.count}` : keyEpoch;
}

/**
 * The epoch of the stage's latest attempt in the journal, as runStageEpoch named it (undefined: the stage has not run
 * in this restart yet). Read by later stages that must use only this attempt's output.
 */
export async function latestEpochId(ctx: CaseContext, stage: StageName): Promise<string | undefined> {
  const base = baseEpochOf(ctx, stage, STAGE_EPOCH_ID);
  const taskId = stageTaskId(ctx.payload.workspaceId, ctx.payload.caseId, stage);
  const generations = (await ctx.journal.list({ taskId })).flatMap((r) => {
    const g = generationOf(r.epochId, base);
    return g === undefined ? [] : [g];
  });
  if (generations.length === 0) {
    return undefined;
  }
  const latest = Math.max(...generations);
  return latest === 1 ? base : `${base}${GENERATION}${latest}`;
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

/** Each failed generation of a stage's epoch is followed by `<epoch>~2`, `<epoch>~3`, ... (a failed step is final in its epoch). */
const GENERATION = "~";

function generationOf(epochId: string, base: string): number | undefined {
  if (epochId === base) {
    return 1;
  }
  const n = epochId.startsWith(`${base}${GENERATION}`) ? Number(epochId.slice(base.length + 1)) : Number.NaN;
  return Number.isInteger(n) && n >= 2 ? n : undefined;
}

interface Earlier {
  /** Activity results that succeeded in an earlier generation: carried over, not run again. */
  readonly succeeded: ReadonlyMap<string, JsonValue>;
  /** Steps that failed in an earlier generation: they run again. */
  readonly failed: ReadonlySet<string>;
}

/**
 * The epoch generation this attempt runs in. A step that failed is final within its epoch, so when the latest
 * generation has a failed step the stage moves to the next one: the failed step runs again, and the steps that
 * succeeded before are carried over from the journal (never run twice).
 */
async function currentGeneration(ctx: CaseContext, taskId: string, base: string, expectedStepIds: readonly string[]) {
  const tenancy = { workspaceId: ctx.payload.workspaceId };
  const records = (await ctx.journal.list({ taskId })).filter((r) => generationOf(r.epochId, base) !== undefined);
  let generation = Math.max(1, ...records.map((r) => generationOf(r.epochId, base) ?? 1));
  const name = (g: number): string => (g === 1 ? base : `${base}${GENERATION}${g}`);
  let plan = await planOmegaDurableTaskRecovery({ taskId, epochId: name(generation), journal: ctx.journal, tenancy, expectedStepIds });
  if (plan.failedStepIds.length > 0) {
    generation += 1;
    plan = await planOmegaDurableTaskRecovery({ taskId, epochId: name(generation), journal: ctx.journal, tenancy, expectedStepIds });
  }
  const older = records.filter((r) => (generationOf(r.epochId, base) ?? 1) < generation);
  const succeeded = new Map<string, JsonValue>();
  for (const r of older) {
    if (r.status === "succeeded" && r.stepKind === "activity" && r.result !== undefined) {
      succeeded.set(r.stepId, r.result);
    }
  }
  const failed = new Set(older.filter((r) => r.status === "failed").map((r) => r.stepId));
  return { epochId: name(generation), plan, earlier: { succeeded, failed } satisfies Earlier };
}

interface Carry {
  /** The step's idempotency key in the stage's first generation: the same in every attempt. */
  readonly key: string;
  readonly carried?: JsonValue;
  readonly retried: boolean;
}

function toDefinition(ctx: CaseContext, stage: StageName, step: StageStep, carry: Carry): OmegaDurableTaskStepDefinition {
  const { caseId } = ctx.payload;
  const agent = STAGE_AGENT[stage];
  return {
    stepId: step.id,
    stepKind: step.kind,
    handler: async ({ priorResults }) => {
      if (carry.carried !== undefined) {
        ctx.log.write({
          caseId, agent, stage, step: step.id, event: "step.replayed", idempotentSkip: true, resumed: ctx.resumed,
          detail: "succeeded in an earlier attempt; carried over from the journal, not run again",
        });
        return { result: carry.carried };
      }
      if (carry.retried) {
        ctx.log.write({ caseId, agent, stage, step: step.id, event: "step.retried", resumed: ctx.resumed, detail: "failed in an earlier attempt; running it again" });
      }
      ctx.log.write({ caseId, agent, stage, step: step.id, event: "step.started", resumed: ctx.resumed });
      const result = await step.run({ idempotencyKey: carry.key, prior: priorResults });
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
