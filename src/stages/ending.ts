import { NEEDS_YOU_MAX_CHARS } from "../constants.js";
import type { CaseEnding } from "../store/case-ending.js";
import type { CaseContext } from "./context.js";

/**
 * Record how the case ended as a `case.meta` line (`ending`, `endingWhy`), which the read model turns into the case's
 * status. The event name is written out here: importing store/case-meta would import the workflow back into the stages.
 */
export function recordEnding(ctx: CaseContext, agent: string, stage: string, ending: CaseEnding, why: string): void {
  ctx.log.write({
    caseId: ctx.payload.caseId, agent, stage, event: "case.meta",
    detail: JSON.stringify({ ending, endingWhy: why.slice(0, NEEDS_YOU_MAX_CHARS) }),
  });
}
