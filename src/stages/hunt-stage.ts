import type { JsonObject } from "@future-agi/omega-core";
import { z } from "zod";
import { HUNT_PR_MAX_LEADS, HUNT_REPO_MAX_LEADS } from "../constants.js";
import { FindingSchema, LeadSchema, findingId, type Finding } from "../hunt/finding.js";
import type { CaseContext } from "./context.js";
import { runStageEpoch } from "./stage-epoch.js";
import { output, requireScreened, type StageArgs } from "./stage-util.js";

/**
 * The Hunter on a `pr_review` case (docs/architecture.md §17.1 steps 3-4): read the leads once (journaled, so
 * a resumed case proves the same ones), then prove each, at most HUNT_PR_MAX_LEADS, as its own journaled
 * activity. Proof tests stay in our evidence; nothing is pushed to the author's branch. Deliver posts the review.
 */
export async function huntPr(ctx: CaseContext, args: StageArgs): Promise<JsonObject> {
  const hunt = ctx.ports.hunt;
  if (hunt === undefined) {
    return output("change", "skipped", "no Hunter for this case", undefined, { headSha: "", diffLines: 0, findings: "" });
  }
  await requireScreened(ctx, "change", args, "run_tirion");
  const leadEpoch = await runStageEpoch(ctx, "change", [
    { id: "hunt-leads", kind: "activity", run: async () => ({ leads: JSON.parse(JSON.stringify((await hunt.leads()).slice(0, ctx.payload.kind === "repo_hunt" ? HUNT_REPO_MAX_LEADS : HUNT_PR_MAX_LEADS))) as JsonObject[] }) },
  ], { taskSuffix: "hunt", epochId: "leads" });
  const leads = z.object({ leads: z.array(LeadSchema) }).parse(leadEpoch.results["hunt-leads"]).leads;
  const stepId = (id: string): string => `prove-${id.slice(0, 12)}`;
  const proofs = leads.length === 0 ? undefined : await runStageEpoch(ctx, "change", leads.map((lead) => ({
    id: stepId(findingId(lead)),
    kind: "activity" as const,
    run: async () => JSON.parse(JSON.stringify(await hunt.prove(lead))) as JsonObject,
  })), { taskSuffix: "hunt", epochId: "prove" });
  const findings: Finding[] = leads.map((lead) => FindingSchema.parse(proofs?.results[stepId(findingId(lead))]));
  for (const f of findings) {
    ctx.log.narrate({
      caseId: ctx.payload.caseId, agent: "Hunter", stage: "change",
      what: f.status === "confirmed" ? `Proved a bug in ${f.lead.file}` : `Could not prove a lead in ${f.lead.file}`,
      why: `${f.lead.claim}: ${f.reason}`,
      source: f.lead.source.startsWith("sonar") ? { type: "sonar", ref: f.lead.rule } : { type: "lesson", ref: `PR #${f.lead.lessonPrs.join(", #")}` },
    });
  }
  const confirmed = findings.filter((f) => f.status === "confirmed").length;
  const why = leads.length === 0 ? "no leads in this PR" : `${confirmed} of ${leads.length} lead(s) proved with a failing test`;
  const steps = { steps: leadEpoch.steps + (proofs?.steps ?? 0), replayed: leadEpoch.replayed + (proofs?.replayed ?? 0), results: {} };
  return output("change", "done", why, steps, { headSha: "", diffLines: 0, findings: JSON.stringify(findings) });
}
