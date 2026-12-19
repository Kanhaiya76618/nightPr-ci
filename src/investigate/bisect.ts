import { z } from "zod";
import type { CaseContext } from "../stages/context.js";
import { runStageEpoch } from "../stages/stage-epoch.js";

export const BisectCommitSchema = z.strictObject({
  sha: z.string().min(7),
  author: z.string(),
  message: z.string(),
  files: z.array(z.string()),
});
export type BisectCommit = z.infer<typeof BisectCommitSchema>;

export type ProbeResult = "good" | "bad";

export interface BisectProbe {
  readonly n: number;
  readonly sha: string;
  readonly result: ProbeResult;
}

export interface BisectResult {
  readonly culprit?: BisectCommit;
  readonly probes: readonly BisectProbe[];
  /** The probe budget ran out before one commit was left. */
  readonly exhausted: boolean;
}

export interface BisectInput {
  /** Commits after the last green one, oldest first; the last one (HEAD) is known bad. */
  readonly commits: readonly BisectCommit[];
  readonly maxProbes: number;
}

/**
 * Night Bisect: binary search between the last green commit and HEAD using only the failing command. Each probe
 * is its own journaled activity (`bisect-probe-<n>` in epoch `probe-<n>`), so after a crash finished probes
 * are replayed from the journal and only the unfinished one runs again. The search is deterministic, so the
 * replayed probes name the same commits.
 */
export async function nightBisect(
  ctx: CaseContext,
  input: BisectInput,
  probe: (sha: string) => Promise<ProbeResult>,
): Promise<BisectResult> {
  const { commits } = input;
  if (commits.length === 0) {
    return { probes: [], exhausted: false };
  }
  const probes: BisectProbe[] = [];
  let good = -1;
  let bad = commits.length - 1;
  while (bad - good > 1 && probes.length < input.maxProbes) {
    const mid = Math.floor((good + bad) / 2);
    const commit = commits[mid];
    if (commit === undefined) {
      break;
    }
    const n = probes.length + 1;
    const result = await journaledProbe(ctx, n, commit.sha, probe);
    probes.push({ n, sha: commit.sha, result });
    if (result === "bad") {
      bad = mid;
    } else {
      good = mid;
    }
  }
  const found = bad - good === 1;
  return { ...(found ? { culprit: commits[bad] } : {}), probes, exhausted: !found };
}

async function journaledProbe(ctx: CaseContext, n: number, sha: string, probe: (sha: string) => Promise<ProbeResult>): Promise<ProbeResult> {
  const stepId = `bisect-probe-${n}`;
  const epoch = await runStageEpoch(
    ctx,
    "investigate",
    [{ id: stepId, kind: "activity", run: async () => ({ sha, result: await probe(sha) }) }],
    { taskSuffix: "bisect", epochId: `probe-${n}` },
  );
  const recorded = z.object({ sha: z.string(), result: z.enum(["good", "bad"]) }).parse(epoch.results[stepId]);
  if (recorded.sha !== sha) {
    throw new Error(`journal probe ${n} tested ${recorded.sha}, expected ${sha}`);
  }
  return recorded.result;
}
