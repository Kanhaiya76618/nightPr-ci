import type { JsonObject, JsonValue } from "@future-agi/omega-core";
import { guardCheck } from "../guard/audit.js";
import { checkScreenedFirst, type Violation } from "../guard/rules.js";
import type { NarrationSource } from "../log/night-log.js";
import { effectiveKind } from "../investigate/effective-kind.js";
import { DiagnosisSchema, type CaseKind, type Diagnosis, type StageName, type StageStatus } from "../schemas/case.js";
import type { Verdict } from "../sentinel/verdict.js";
import { SonarIssueRefSchema, type SonarIssueRef } from "../verify/sonar-issue.js";
import { STAGE_AGENT, type CaseContext } from "./context.js";
import type { StageEpoch } from "./stage-epoch.js";

export type StageArgs = Readonly<Record<string, JsonValue>>;

/** A stage's checkpointed output: status, why, and step counts. */
export function output(stage: StageName, status: StageStatus, why: string, epoch: StageEpoch | undefined, extra: JsonObject): JsonObject {
  return { stage, status, why, steps: epoch?.steps ?? 0, replayedSteps: epoch?.replayed ?? 0, ...extra };
}

export function narrate(ctx: CaseContext, stage: StageName, what: string, why: string, source: NarrationSource | string): void {
  ctx.log.narrate({
    caseId: ctx.payload.caseId,
    agent: STAGE_AGENT[stage],
    stage,
    what,
    why,
    source: typeof source === "string" ? { type: "log", ref: source } : source,
  });
}

/** Template values arrive as their JSON type, or as "" when the referenced field was missing. */
export function optString(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function optNumber(value: JsonValue | undefined): number | undefined {
  const n = typeof value === "string" && value.length > 0 ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

export function verdictOf(args: StageArgs): Verdict | undefined {
  const v = args["verdict"];
  return v === "clear" || v === "caution" || v === "quarantine" ? v : undefined;
}

export function quarantined(args: StageArgs): boolean {
  return verdictOf(args) === "quarantine";
}

/** The open SonarQube issue Reproduce read, for a `sonar_issue` case. */
export function sonarIssueOf(args: StageArgs): SonarIssueRef | undefined {
  const raw = optString(args["sonarIssue"]);
  return raw === undefined ? undefined : SonarIssueRefSchema.parse(JSON.parse(raw));
}

/** The Detective's answer in a stage's `diagnosis` argument, when it is a valid Diagnosis. */
export function diagnosisOf(args: StageArgs): Diagnosis | undefined {
  const raw = optString(args["diagnosis"]);
  if (raw === undefined) {
    return undefined;
  }
  try {
    const parsed = DiagnosisSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The case's effective kind in a stage after Investigate: Investigate's `kind` (else the diagnosis's classification)
 * for a case opened as `unknown`; the opening kind otherwise, and always for a quarantined case.
 */
export function kindOf(ctx: CaseContext, args: StageArgs): CaseKind {
  return effectiveKind(ctx.payload.kind, optString(args["kind"]) ?? diagnosisOf(args)?.classification, quarantined(args));
}

/**
 * The takeover hook of a stage whose steps run the sandbox: a dead worker's DockerSandbox lease and leftover
 * containers are cleared first (the step's own run is the check-before-act). A refusal is logged and thrown.
 */
export function sandboxTakeover(ctx: CaseContext, stage: StageName): (stepIds: readonly string[]) => Promise<void> {
  return async (stepIds) => {
    const recover = ctx.ports.recoverSandbox;
    if (recover === undefined || !stepIds.some((id) => id.startsWith("test-run-") || id.startsWith("self-heal-"))) {
      return;
    }
    const base = { caseId: ctx.payload.caseId, agent: STAGE_AGENT[stage], stage, resumed: true };
    try {
      const recovery = await recover();
      ctx.log.write({ ...base, event: "sandbox.recovered", detail: `${recovery.status}: ${recovery.detail}` });
    } catch (error) {
      ctx.log.write({ ...base, event: "sandbox.recovery_refused", detail: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  };
}

/** Record the guard's re-check of Tirion's diff: one allow, or one deny per violated rule. */
export async function auditDiffRecheck(ctx: CaseContext, violations: readonly Violation[]): Promise<void> {
  for (const violation of violations.length === 0 ? [undefined] : violations) {
    await guardCheck(ctx.audit, { workspaceId: ctx.payload.workspaceId, principal: "Fixer", action: "diff_recheck", resource: `case:${ctx.payload.caseId}`, violation });
  }
}

/**
 * Guard rule "screen first": Docker, Tirion and Chromium never run for a case without a Screen verdict or with
 * `quarantine`. The decision goes to the audit ledger either way; a refusal throws.
 */
export async function requireScreened(ctx: CaseContext, stage: StageName, args: StageArgs, action: string): Promise<void> {
  const violation = checkScreenedFirst(verdictOf(args));
  const ok = await guardCheck(ctx.audit, {
    workspaceId: ctx.payload.workspaceId,
    principal: STAGE_AGENT[stage],
    action,
    resource: `case:${ctx.payload.caseId}`,
    violation,
  });
  if (!ok) {
    throw new Error(`guard refused ${action}: ${violation?.detail ?? "screen first"}`);
  }
}
