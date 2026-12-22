import { z } from "zod";
import { buildPrBody, type PrBodyInput } from "../courier/pr-body.js";
import { LessonSchema } from "../memory/lessons.js";
import { caseProof } from "./bug-proof.js";
import type { CaseContext } from "./context.js";
import { currentFailingOutput } from "./early-stages.js";
import { diagnosisOf, optString, sonarIssueOf, type StageArgs } from "./stage-util.js";

type Change = Pick<PrBodyInput, "changeSet" | "gates" | "pending" | "decision" | "retryNotPushed">;

/** The PR body from what the earlier stages found: the same inputs always give the same text. */
export async function prBodyOf(ctx: CaseContext, args: StageArgs, change: Change): Promise<string> {
  const failingTests = z.array(z.string()).safeParse(args["failingTests"]);
  const proof = caseProof(ctx);
  return buildPrBody({
    caseId: ctx.payload.caseId,
    title: ctx.payload.title,
    sonarIssue: sonarIssueOf(args),
    failingTests: failingTests.success ? failingTests.data : [],
    failingOutput: (await currentFailingOutput(ctx)) ?? "",
    rootCause: diagnosisOf(args)?.why ?? "",
    culprit: ctx.ports.bisect?.commits.find((c) => c.sha === optString(args["culpritSha"])),
    lessons: z.array(LessonSchema).parse(JSON.parse(optString(args["lessons"]) ?? "[]")),
    regressionTest: proof === undefined ? undefined : { path: proof.testPath, claim: proof.claim },
    ...change,
  });
}
