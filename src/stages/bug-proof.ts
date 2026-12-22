import type { JsonObject } from "@future-agi/omega-core";
import { z } from "zod";
import { checkChangeSet, checkProofKept, type Violation } from "../guard/rules.js";
import { failsIn } from "../hunt/finding.js";
import { ProofWriteSchema } from "../hunt/proof-file.js";
import type { ChangeSet, Proof, TestRun } from "../schemas/case.js";
import { caseBranch } from "../tools/github-port.js";
import type { CaseContext } from "./context.js";
import { recordEnding } from "./ending.js";
import { runStageEpoch, type StageEpoch } from "./stage-epoch.js";
import { narrate, output } from "./stage-util.js";

/**
 * A `repo_bug` case and its proof test (docs/architecture.md §17.2): the hunt's new failing test rides in the case
 * payload, is written into the case worktree before Reproduce runs the tests, and becomes the fix's regression test.
 * The case goes on only when that test itself fails; the Fixer may not edit or delete it; Verify needs it to pass.
 */

/** The proof a repo_bug case carries; undefined for every other kind. */
export function caseProof(ctx: CaseContext): Proof | undefined {
  return ctx.payload.kind === "repo_bug" ? ctx.payload.proof : undefined;
}

/** Deliver's words for a repo_bug that came without a proof: never "could not reproduce". */
export const NO_PROOF_WHY = "no proof test came with this repo_bug case, so nothing was run or fixed (it was queued without one); the next bug hunt proves it again";
const NO_WORKTREE_WHY = "no case worktree to write the proof test into, so nothing was run or fixed";

const WrittenSchema = ProofWriteSchema.extend({ idempotentSkip: z.literal(true).optional() });

type Placed =
  | { readonly proof: Proof }
  | { readonly why: string; readonly outcome: "no_proof" | "proof_refused"; readonly epoch?: StageEpoch };

/** The proof test in the case worktree: one journaled check-before-act activity per stage attempt; or why not. */
async function placeProof(ctx: CaseContext, stage: "reproduce" | "change"): Promise<Placed> {
  const proof = caseProof(ctx);
  if (proof === undefined) {
    return { why: NO_PROOF_WHY, outcome: "no_proof" };
  }
  const write = ctx.ports.writeProof;
  if (write === undefined) {
    return { why: NO_WORKTREE_WHY, outcome: "proof_refused" };
  }
  const epoch = await runStageEpoch(ctx, stage, [{
    id: "write-proof",
    kind: "activity",
    run: async () => {
      const w = await write(proof);
      return JSON.parse(JSON.stringify({ ...w, ...(w.status === "already_there" ? { idempotentSkip: true } : {}) })) as JsonObject;
    },
  }], { taskSuffix: "proof" });
  const written = WrittenSchema.parse(epoch.results["write-proof"]);
  if (written.status === "refused") {
    return { why: `the proof test was refused: ${written.reason ?? written.path}`, outcome: "proof_refused", epoch };
  }
  narrate(ctx, stage, written.status === "written" ? `Wrote the proof test ${proof.testPath}` : `The proof test ${proof.testPath} is in place`,
    `it proves: ${proof.claim}`, { type: "file", ref: proof.testPath });
  return { proof };
}

/** Reproduce of a repo_bug, before any test runs: the proof test in place, or the stage's output when the case stops. */
export async function proofBeforeTests(ctx: CaseContext): Promise<{ readonly proof: Proof } | { readonly stop: JsonObject }> {
  const placed = await placeProof(ctx, "reproduce");
  if ("proof" in placed) {
    return placed;
  }
  const refused = placed.outcome === "proof_refused";
  narrate(ctx, "reproduce", refused ? "Reproduce: the proof test was refused" : "Reproduce: no proof test", placed.why, "reproduce/write-proof");
  if (refused) {
    ctx.log.write({ caseId: ctx.payload.caseId, agent: "Reproducer", stage: "reproduce", event: "case.needs_person", detail: placed.why });
  }
  recordEnding(ctx, "Reproducer", "reproduce", refused ? "parked" : "needs_proof", placed.why);
  return {
    stop: output("reproduce", refused ? "needs_person" : "done", placed.why, placed.epoch, {
      outcome: placed.outcome, route: "deliver", failingTests: [], flakyTests: [], excerpt: "",
    }),
  };
}

/**
 * After the runs: a repo_bug goes on only when its proof test itself failed. Runs that failed elsewhere while the proof
 * passed go to a person; undefined when the proof failed (go on) or every run passed (the caller says it could not
 * reproduce, which is then true).
 */
export function proofDidNotFail(
  ctx: CaseContext, epoch: StageEpoch, proof: Proof, runs: readonly TestRun[], failingTests: readonly string[],
): JsonObject | undefined {
  if (runs.some((r) => failsIn(r, proof.testPath)) || runs.every((r) => r.exitCode === 0)) {
    return undefined;
  }
  const why = `the runs failed, but not in the proof test ${proof.testPath} (failing: ${failingTests.join(", ") || "none named"})`;
  narrate(ctx, "reproduce", "Reproduce: the proof test did not fail", why, "reproduce/test-run-1");
  ctx.log.write({ caseId: ctx.payload.caseId, agent: "Reproducer", stage: "reproduce", event: "case.needs_person", detail: why });
  recordEnding(ctx, "Reproducer", "reproduce", "parked", why);
  return output("reproduce", "needs_person", why, epoch, {
    outcome: "proof_not_failing", route: "deliver", failingTests: [...failingTests], flakyTests: [], excerpt: "",
  });
}

/** Why Reproduce could not reproduce: with a proof, it is that test that passed. */
export function notReproducedWhy(proof: Proof | undefined, runs: number): string {
  return proof === undefined
    ? `could not reproduce: ${runs} of ${runs} runs passed`
    : `could not reproduce: the proof test ${proof.testPath} passed in ${runs} of ${runs} runs`;
}

/** Change of a repo_bug: the proof test put back first (a lost worktree, a restart); the stage's output when it can't be. */
export async function proofBeforeFix(ctx: CaseContext): Promise<JsonObject | undefined> {
  if (caseProof(ctx) === undefined) {
    return undefined;
  }
  const placed = await placeProof(ctx, "change");
  if ("proof" in placed) {
    return undefined;
  }
  narrate(ctx, "change", "Fix parked for a person", placed.why, "change/write-proof");
  return output("change", "needs_person", placed.why, placed.epoch, { headSha: "", diffLines: 0, findings: "" });
}

/** The guard's re-check of a case's ChangeSet; a repo_bug's proof test must be in it exactly as proved. */
export function caseViolations(ctx: CaseContext, changeSet: ChangeSet): Violation[] {
  const proof = caseProof(ctx);
  const kept = proof === undefined ? undefined : checkProofKept(changeSet, proof);
  return [...checkChangeSet(changeSet, caseBranch(ctx.payload.caseId), ctx.policy), ...(kept === undefined ? [] : [kept])];
}
