import type { JsonObject } from "@future-agi/omega-core";
import { z } from "zod";
import { EVAL_MIN_SCORE, TEST_RUNS, VERIFY_ATTEMPTS } from "../constants.js";
import { openDraftPrStep, pushStep, updatePrBodyStep } from "../courier/actions.js";
import { checkChangeSet } from "../guard/rules.js";
import { LessonSchema } from "../memory/lessons.js";
import { ChangeSetSchema, TestRunSchema, type ChangeSet } from "../schemas/case.js";
import { caseBranch } from "../tools/github-port.js";
import { buildFixTask, tirionFailure } from "../tools/tirion.js";
import { evaluateFix, type EvalResult } from "../verify/evaluate.js";
import { decide, isUnanswered, type GateResult } from "../verify/promotion.js";
import type { CaseContext } from "./context.js";
import { healedRun } from "../reproduce/self-heal.js";
import { currentFailingOutput, healRoundsOf, healSteps } from "./early-stages.js";
import { prBodyOf } from "./pr-text.js";
import { runStageEpoch, type StageStep } from "./stage-epoch.js";
import { auditDiffRecheck, kindOf, narrate, optString, output, requireScreened, sandboxTakeover, sonarIssueOf, verdictOf, type StageArgs } from "./stage-util.js";
import { JourneyResultSchema, witnessStep } from "../witness/witness.js";

interface Attempt {
  readonly gates: GateResult[];
  readonly failed: boolean;
  readonly feedback: string;
  readonly prNumber: number;
  readonly headSha: string;
  /** The change the PR shows: the last one that was pushed. */
  readonly pushed?: ChangeSet;
}

const AnswerSchema = z.object({ status: z.enum(["passed", "failed", "skipped"]), reason: z.string() });
const SonarSchema = AnswerSchema.extend({ issue: AnswerSchema.optional() });
const CloudSchema = z.object({ status: z.enum(["passed", "failed", "timed_out"]), reason: z.string() });
const PrSchema = z.object({ prNumber: z.number() });

/**
 * Verify (docs/architecture.md §5): guard re-check, tests x3 and the Sonar check run first, so nothing known
 * bad reaches GitHub; then push, draft PR, the SonarQube Cloud PR gate and the eval; then the proof receipt and
 * Omega's decidePromotion. A failing gate sends its evidence back to Tirion once (a new journal epoch per
 * attempt); a second failure parks the case.
 */
export async function verify(ctx: CaseContext, args: StageArgs): Promise<JsonObject> {
  const firstSha = optString(args["headSha"]);
  if (verdictOf(args) === "quarantine" || firstSha === undefined) {
    return output("verify", "skipped", "no change to verify", undefined, { prNumber: 0, promotion: "", headSha: "" });
  }
  let attempt: Attempt | undefined;
  let steps = 0;
  for (let n = 1; n <= VERIFY_ATTEMPTS; n++) {
    const changeSet = n === 1 ? undefined : await retryFix(ctx, args, n, attempt?.feedback ?? "");
    if (n > 1 && changeSet === undefined) {
      break;
    }
    const before: Attempt | undefined = attempt;
    const next = await runAttempt(ctx, args, n, changeSet);
    // A retry that fails before its push still belongs to the PR the first attempt opened.
    attempt = next.prNumber === 0 && before?.pushed !== undefined ? { ...next, prNumber: before.prNumber, pushed: before.pushed } : next;
    steps += attempt.gates.length;
    if (!attempt.failed) {
      break;
    }
    narrate(ctx, "verify", `Verify attempt ${n} failed`, attempt.feedback, `verify/attempt-${n}`);
  }
  return finish(ctx, args, attempt, steps);
}

async function runAttempt(ctx: CaseContext, args: StageArgs, n: number, retried: ChangeSet | undefined): Promise<Attempt> {
  const local = await runStageEpoch(ctx, "verify", localSteps(ctx, args, retried), {
    taskSuffix: `attempt-${n}`, epochId: "local", onTakeover: sandboxTakeover(ctx, "verify"),
  });
  const changeSet = ChangeSetSchema.parse(local.results["read-changeset"]);
  const violations = checkChangeSet(changeSet, caseBranch(ctx.payload.caseId), ctx.policy);
  const runs = Array.from({ length: TEST_RUNS }, (_, i) => (
    i === 0 ? healedRun(local.results, healRoundsOf(ctx)) : TestRunSchema.parse(local.results[`test-run-${i + 1}`])));
  const sonar = SonarSchema.parse(local.results["sonar-check"]);
  const failedRuns = runs.filter((r) => r.exitCode !== 0);
  const gates: GateResult[] = [
    { id: "guard", status: violations.length === 0 ? "passed" : "failed", detail: violations.length === 0 ? "diff within the rules" : violations.map((v) => v.rule).join(", ") },
    { id: "tests_x3", status: failedRuns.length === 0 ? "passed" : "failed", detail: `${runs.length - failedRuns.length} of ${runs.length} runs passed` },
    ...(await witnessGate(ctx, args, n, changeSet.headSha)),
    { id: "sonar_check", status: sonar.status, detail: sonar.reason, required: sonarRequired(ctx) },
    ...sonarIssueGate(ctx, sonar),
  ];
  const localFailed = gates.some((g) => g.status === "failed");
  if (localFailed) {
    const tests = failedRuns.flatMap((r) => r.failingTests).join(", ");
    return { gates, failed: true, feedback: feedbackOf(gates, tests), prNumber: 0, headSha: changeSet.headSha };
  }
  const body = await prBodyOf(ctx, args, { changeSet, gates, pending: ["cloud_gate", "eval"] });
  const remote = await runStageEpoch(ctx, "verify", remoteSteps(ctx, args, changeSet, body), { taskSuffix: `attempt-${n}`, epochId: "remote" });
  const prNumber = PrSchema.parse(remote.results["open-draft-pr"]).prNumber;
  const cloud = CloudSchema.parse(remote.results["cloud-gate"]);
  const evalResult = remote.results["eval"] as unknown as EvalResult;
  gates.push(
    // No answer is not a failure of the fix (Tirion can't repair it), and never a pass.
    { id: "cloud_gate", status: cloud.status === "timed_out" ? "skipped" : cloud.status, detail: cloud.reason, required: sonarRequired(ctx) },
    { id: "eval", status: evalResult.passed ? "passed" : "failed", detail: `score ${evalResult.score.toFixed(2)}: ${evalResult.questions.filter((q) => q.score < 1).map((q) => q.reason).join("; ") || "all questions met"}` },
  );
  const failed = gates.some((g) => g.status === "failed");
  return { gates, failed, feedback: feedbackOf(gates, ""), prNumber, headSha: changeSet.headSha, pushed: changeSet };
}

/** `sonar.gate` in nightcrawler.yml: a skipped Sonar gate parks the case, unless the repo says `advisory`. */
function sonarRequired(ctx: CaseContext): boolean {
  return ctx.sonarGate !== "advisory";
}

/** Why the fix waits for a person, gate by gate; "" when nothing holds it back. */
function parkedReason(gates: readonly GateResult[]): string {
  return gates.flatMap((g) => {
    if (g.status === "failed") {
      return [`${g.id} failed: ${g.detail}`];
    }
    return isUnanswered(g) ? [`${g.id} is required but was skipped: ${g.detail}`] : [];
  }).join("; ");
}

/**
 * A case opened from a SonarQube issue is fixed only when that issue is gone from its file: the counterpart of a
 * failing test that now passes. Without an answer (the analyzer is down or can't see the rule) a person decides.
 */
function sonarIssueGate(ctx: CaseContext, sonar: z.infer<typeof SonarSchema>): GateResult[] {
  if (ctx.payload.kind !== "sonar_issue") {
    return [];
  }
  const proof = sonar.issue ?? { status: "skipped" as const, reason: `nothing checked that the issue is gone: ${sonar.reason}` };
  return [{ id: "sonar_issue", status: proof.status, detail: proof.reason, required: true }];
}

/**
 * Gate 3, Witness (web apps with a `witness:` block): each journey on the base commit and on the fix, each run a
 * journaled activity. The gate passes when every journey passes on the fix; the base run is the "before" image.
 */
async function witnessGate(ctx: CaseContext, args: StageArgs, n: number, headSha: string): Promise<GateResult[]> {
  const w = ctx.ports.witness;
  if (w === undefined || w.journeys.length === 0) {
    return [];
  }
  await requireScreened(ctx, "verify", args, "run_chromium");
  const steps = w.journeys.flatMap((j) => [
    witnessStep(() => w.run("before", j), "before", w.baseSha, j),
    witnessStep(() => w.run("after", j), "after", headSha, j),
  ]);
  const epoch = await runStageEpoch(ctx, "verify", steps, { taskSuffix: `attempt-${n}`, epochId: "witness" });
  const after = w.journeys.map((j) => JourneyResultSchema.parse(epoch.results[`witness-after-${j}`]));
  const failed = after.filter((r) => !r.passed);
  const detail = failed.length === 0
    ? `${after.length} journey(s) pass in Chromium on the fix`
    : failed.map((r) => `${r.journey}: ${r.error ?? "failed"}`).join("; ");
  narrate(ctx, "verify", failed.length === 0 ? "Witness: the app works in Chromium" : "Witness: a journey fails on the fix", detail,
    { type: "file", ref: `evidence/${(failed[0] ?? after[0])?.screenshot ?? ""}` });
  return [{ id: "witness", status: failed.length === 0 ? "passed" : "failed", detail }];
}

function localSteps(ctx: CaseContext, args: StageArgs, retried: ChangeSet | undefined): StageStep[] {
  const [first, ...rest] = Array.from({ length: TEST_RUNS }, (_, i): StageStep => ({
    id: `test-run-${i + 1}`,
    kind: "activity",
    run: async () => ({ ...(await ctx.ports.runVerifyTests(i + 1)) }),
  }));
  const issue = sonarIssueOf(args);
  return [
    { id: "read-changeset", kind: "activity", run: async () => JSON.parse(JSON.stringify(retried ?? (await ctx.ports.readChangeSet()))) as JsonObject },
    ...(first === undefined ? [] : [first]),
    // A sonar_issue case ran no test before this one: a missing artifact is ours to fetch, not a fault of the fix.
    ...(ctx.payload.kind === "sonar_issue" ? healSteps(ctx, () => ctx.ports.runVerifyTests(1)) : []),
    ...rest,
    {
      id: "sonar-check",
      kind: "activity",
      run: async ({ prior }) => {
        const result = await ctx.ports.sonarCheck(ChangeSetSchema.parse(prior["read-changeset"]), issue);
        return { status: result.status, reason: result.reason, ...(result.issue === undefined ? {} : { issue: { ...result.issue } }) };
      },
    },
  ];
}

function remoteSteps(ctx: CaseContext, args: StageArgs, changeSet: ChangeSet, body: string): StageStep[] {
  const branch = caseBranch(ctx.payload.caseId);
  const d = { github: ctx.github, caseId: ctx.payload.caseId };
  return [
    pushStep(d, branch, changeSet.headSha),
    openDraftPrStep(d, { head: branch, title: ctx.payload.title, body }),
    {
      id: "cloud-gate",
      kind: "activity",
      run: async ({ prior }) => {
        const r = await ctx.ports.cloudGate(PrSchema.parse(prior["open-draft-pr"]).prNumber, changeSet.headSha);
        return { status: r.status, reason: r.reason };
      },
    },
    {
      id: "eval",
      kind: "compute",
      run: () => {
        const lessons = z.array(LessonSchema).parse(JSON.parse(optString(args["lessons"]) ?? "[]"));
        const suspectFiles = z.array(z.string()).parse(JSON.parse(optString(args["suspectFiles"]) ?? "[]"));
        return JSON.parse(JSON.stringify(evaluateFix({ changeSet, suspectFiles, lessons, maxDiffLines: ctx.policy.maxDiffLines }, EVAL_MIN_SCORE))) as JsonObject;
      },
    },
  ];
}

function feedbackOf(gates: readonly GateResult[], failingTests: string): string {
  const failed = gates.filter((g) => g.status === "failed").map((g) => `${g.id}: ${g.detail}`);
  return [...failed, ...(failingTests === "" ? [] : [`failing tests: ${failingTests}`])].join("\n");
}

/** Attempt n > 1: Tirion gets the failing evidence once more, on the same branch; the guard re-checks the diff. */
async function retryFix(ctx: CaseContext, args: StageArgs, n: number, feedback: string): Promise<ChangeSet | undefined> {
  const task = buildFixTask({
    title: ctx.payload.title, kind: kindOf(ctx, args), why: "see the verification evidence", evidence: [],
    failingOutput: (await currentFailingOutput(ctx)) ?? "", feedback, sonarIssue: sonarIssueOf(args),
  });
  const epoch = await runStageEpoch(ctx, "verify", [
    {
      id: "tirion-retry",
      kind: "activity",
      run: async () => {
        const r = await ctx.ports.runFixer(task);
        return { exit: r.exit_classification, sessionId: r.session_id, ...(r.exit_classification === "success" ? {} : { error: tirionFailure(r) }) };
      },
    },
    { id: "read-changeset", kind: "activity", run: async () => JSON.parse(JSON.stringify(await ctx.ports.readChangeSet())) as JsonObject },
  ], { taskSuffix: `attempt-${n}`, epochId: "fix" });
  const exit = z.object({ exit: z.string() }).parse(epoch.results["tirion-retry"]).exit;
  const changeSet = ChangeSetSchema.parse(epoch.results["read-changeset"]);
  const violations = checkChangeSet(changeSet, caseBranch(ctx.payload.caseId), ctx.policy);
  await auditDiffRecheck(ctx, violations);
  return exit === "success" && violations.length === 0 ? changeSet : undefined;
}

/** The PR body once more, now that every gate has answered and the decision is made. */
async function describeResult(ctx: CaseContext, args: StageArgs, attempt: Attempt | undefined, decision: { promotion: string; parked: string }): Promise<void> {
  if (attempt?.pushed === undefined) {
    return;
  }
  const retryNotPushed = attempt.pushed.headSha !== attempt.headSha;
  const body = await prBodyOf(ctx, args, { changeSet: attempt.pushed, gates: attempt.gates, decision, retryNotPushed });
  const d = { github: ctx.github, caseId: ctx.payload.caseId };
  await runStageEpoch(ctx, "verify", [updatePrBodyStep(d, attempt.prNumber, body)], { taskSuffix: "promotion", epochId: "pr-body" });
}

async function finish(ctx: CaseContext, args: StageArgs, attempt: Attempt | undefined, steps: number): Promise<JsonObject> {
  const gates = attempt?.gates ?? [];
  const promotion = await runStageEpoch(ctx, "verify", [
    {
      id: "decide-promotion",
      kind: "activity",
      run: () => {
        const out = decide({ ledgerFile: ctx.paths.promotions(ctx.payload.workspaceId), caseId: ctx.payload.caseId, branch: caseBranch(ctx.payload.caseId), gates });
        return { decision: out.decision, decisionId: out.decisionId, receiptStatus: out.receipt.status };
      },
    },
  ], { taskSuffix: "promotion", epochId: "decide" });
  const decision = z.object({ decision: z.string(), receiptStatus: z.string() }).parse(promotion.results["decide-promotion"]);
  const cloud = gates.find((g) => g.id === "cloud_gate");
  const cloudGatePassed = cloud?.status === "passed";
  const ok = decision.decision === "promote" && attempt?.failed === false && !gates.some(isUnanswered);
  // The merge needs the Cloud gate's own pass, whatever `sonar.gate` says (Courier's merge precondition).
  const unmerged = cloudGatePassed ? "" : `not merged: cloud_gate was skipped: ${cloud?.detail ?? "it did not run"}`;
  const parked = ok ? unmerged : parkedReason(gates) || `promotion kernel said ${decision.decision}`;
  await describeResult(ctx, args, attempt, { promotion: decision.decision, parked });
  if (!ok) {
    ctx.log.write({ caseId: ctx.payload.caseId, agent: "Verifier", stage: "verify", event: "case.needs_person", detail: parked });
  }
  const summary = gates.map((g) => `${g.id} ${g.status}`).join(", ");
  const why = ok ? `no gate holds it back (${summary}); promotion kernel said promote` : `parked: ${parked} (${summary}); promotion kernel said ${decision.decision}`;
  narrate(ctx, "verify", ok ? `Proof receipt: promote PR #${attempt?.prNumber ?? 0}` : "Fix parked for a person", why, "verify/decide-promotion");
  return output("verify", ok ? "done" : "needs_person", why, { steps: steps + 1, replayed: promotion.replayed, results: {} }, {
    prNumber: attempt?.prNumber ?? 0,
    headSha: attempt?.headSha ?? "",
    promotion: decision.decision,
    cloudGatePassed,
    receipt: decision.receiptStatus,
    gates: summary,
    parked,
  });
}

