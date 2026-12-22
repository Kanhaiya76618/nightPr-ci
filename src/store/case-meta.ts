import { z } from "zod";
import { MAX_CASE_ATTEMPTS, NEEDS_YOU_MAX_CHARS } from "../constants.js";
import type { CasePayload } from "../schemas/case.js";
import type { Config } from "../schemas/config.js";
import { CASE_ENDINGS } from "./case-ending.js";
import { REPLAY_DETECTIVE_MODEL } from "../workflow/case-workflow.js";

/**
 * What the case page shows about a case beyond its stages: the repository, the branch and commit it is about, the CI
 * run it came from, the attempt and the model. Written as one `case.meta` night-log line (JSON in `detail`) when a
 * worker leases the case, and again when a live case resolves its commit; the read model merges them.
 */
export { NEEDS_YOU_MAX_CHARS } from "../constants.js";

export const CaseMetaSchema = z.object({
  repo: z.string().optional(),
  /** `owner/name` on GitHub. */
  github: z.string().optional(),
  kind: z.string().optional(),
  /** The Detective's classification, when it changed the kind of a case opened as `unknown`. */
  classifiedAs: z.string().optional(),
  ref: z.string().optional(),
  sha: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  subject: z.string().max(300).optional(),
  pullRequest: z.number().int().positive().optional(),
  ciRunId: z.number().int().positive().optional(),
  ciRunUrl: z.string().url().optional(),
  attempt: z.number().int().positive().optional(),
  maxAttempts: z.number().int().positive().optional(),
  model: z.string().optional(),
  /** Why the case waits for a person (a `case.needs_person` line), e.g. it ran out of attempts. */
  needsYou: z.string().max(NEEDS_YOU_MAX_CHARS).optional(),
  /** How the case ended (Deliver records it), and the reason in the Courier's words. */
  ending: z.enum(CASE_ENDINGS).optional(),
  endingWhy: z.string().max(NEEDS_YOU_MAX_CHARS).optional(),
});
export type CaseMeta = z.infer<typeof CaseMetaSchema>;

export const CASE_META_EVENT = "case.meta";

/** Drop undefined fields, so a later line never blanks an earlier value. */
function defined(meta: CaseMeta): CaseMeta {
  return Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined)) as CaseMeta;
}

/** The meta a worker knows at lease time: the payload, the workspace's config, and the attempt. */
export function leaseMeta(payload: CasePayload, config: Config, attempt: number): CaseMeta {
  const ws = config.workspaces.find((w) => w.id === payload.workspaceId);
  const repo = ws?.repos.find((r) => r.name === payload.repo);
  const t = payload.target;
  return defined({
    repo: payload.repo, github: repo?.github, kind: payload.kind,
    ref: t?.ref, sha: t?.sha, pullRequest: t?.prNumber, ciRunId: t?.ciRunId, ciRunUrl: t?.ciRunUrl,
    attempt, maxAttempts: MAX_CASE_ATTEMPTS,
    model: payload.replayDir === undefined ? ws?.models?.detective : REPLAY_DETECTIVE_MODEL,
  });
}

export function metaDetail(meta: CaseMeta): string {
  return JSON.stringify(defined(meta));
}

/** A `case.meta` detail, or undefined when it is not one we wrote. */
export function parseMeta(detail: string): CaseMeta | undefined {
  try {
    const parsed = CaseMetaSchema.safeParse(JSON.parse(detail));
    return parsed.success ? defined(parsed.data) : undefined;
  } catch {
    return undefined;
  }
}
