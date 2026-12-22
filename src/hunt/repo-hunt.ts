import { runOmegaDurableTaskEpoch, type JsonValue, type OmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { PROOF_CLAIM_MAX_CHARS } from "../constants.js";
import type { NightLog } from "../log/night-log.js";
import { ProofSchema, type Proof } from "../schemas/case.js";
import type { CaseCandidate } from "../schedule/sources.js";
import type { StageStep } from "../stages/stage-epoch.js";
import { FindingSchema, findingId, type Finding, type Lead } from "./finding.js";

/**
 * The repo bug hunt (docs/architecture.md §17.2): prove each lead once, as a journaled activity keyed by its
 * finding id, so a crash or a second night never proves (or reports) the same lead twice. Confirmed findings
 * become `repo_bug` cases (case id = the finding's fingerprint); suspected ones go to the report.
 */
export interface RepoHuntInput {
  readonly journal: OmegaDurableTaskJournalStore;
  readonly log: NightLog;
  readonly workspaceId: string;
  readonly repo: string;
  readonly leads: readonly Lead[];
  readonly prove: (lead: Lead) => Promise<Finding>;
}

export interface RepoHuntResult {
  readonly confirmed: readonly Finding[];
  readonly suspected: readonly Finding[];
  readonly candidates: readonly CaseCandidate[];
}

export function findingCandidate(workspaceId: string, repo: string, f: Finding): CaseCandidate {
  const proof = proofOf(f);
  return {
    workspaceId, repo, kind: "repo_bug", priority: "normal",
    title: `Bug in ${f.lead.file}: ${f.lead.claim}`.slice(0, 200),
    signature: { rule: f.lead.rule, file: f.lead.file, snippet: f.lead.snippet },
    target: { ref: "main" },
    ...(proof === undefined ? {} : { proof }),
  };
}

/**
 * The proof a confirmed finding hands to its repo_bug case: the test file and its content, rule, claim and finding id.
 * Undefined when the finding kept no proof content or the proof is over the payload limits (never cut: a cut test is
 * not the test that failed). The fix case then says it has no proof.
 */
export function proofOf(f: Finding): Proof | undefined {
  if (f.status !== "confirmed" || f.proofTest === undefined || f.proofContent === undefined) {
    return undefined;
  }
  const parsed = ProofSchema.safeParse({
    findingId: f.id, rule: f.lead.rule, claim: f.lead.claim.slice(0, PROOF_CLAIM_MAX_CHARS), testPath: f.proofTest, content: f.proofContent,
  });
  return parsed.success ? parsed.data : undefined;
}

export interface EnqueueCounts {
  readonly enqueued: number;
  readonly deduped: number;
}

/**
 * Deliver of a `repo_hunt` case: confirmed findings go on the fair queue as `repo_bug` cases. The queue dedupes
 * by case id (the finding's fingerprint), so a rerun after a crash, or the same bug on another night, adds nothing.
 */
export function enqueueFindingsStep(
  enqueue: (candidates: readonly CaseCandidate[]) => EnqueueCounts,
  workspaceId: string,
  repo: string,
  findings: readonly Finding[],
  id = "enqueue-repo-bugs",
): StageStep {
  return {
    id,
    kind: "activity",
    run: () => {
      const confirmed = findings.filter((f) => f.status === "confirmed").map((f) => findingCandidate(workspaceId, repo, f));
      const counts = enqueue(confirmed);
      const out = { enqueued: counts.enqueued, deduped: counts.deduped, suspected: findings.length - confirmed.length };
      return counts.enqueued === 0 && counts.deduped > 0 ? { ...out, idempotentSkip: true } : out;
    },
  };
}

export async function runRepoHunt(input: RepoHuntInput): Promise<RepoHuntResult> {
  const findings: Finding[] = [];
  for (const lead of input.leads) {
    const id = findingId(lead);
    const receipt = await runOmegaDurableTaskEpoch({
      taskId: `${input.workspaceId}/hunt/${input.repo}`,
      epochId: id,
      journal: input.journal,
      tenancy: { workspaceId: input.workspaceId },
      steps: [{
        stepId: "prove",
        stepKind: "activity",
        handler: async () => ({ result: JSON.parse(JSON.stringify(await input.prove(lead))) as JsonValue }),
      }],
    });
    const step = receipt.steps.find((s) => s.stepId === "prove");
    if (receipt.status !== "succeeded" || step?.result === undefined) {
      input.log.write({ agent: "Hunter", event: "hunt.failed", detail: `${lead.file}: ${step?.error ?? receipt.summary}` });
      continue;
    }
    const finding = FindingSchema.parse(step.result);
    findings.push(finding);
    if (!step.replayed) {
      input.log.write({ agent: "Hunter", event: finding.status === "confirmed" ? "hunt.confirmed" : "hunt.suspected", detail: `${lead.file}: ${finding.reason}` });
    }
  }
  const confirmed = findings.filter((f) => f.status === "confirmed");
  return {
    confirmed,
    suspected: findings.filter((f) => f.status === "suspected"),
    candidates: confirmed.map((f) => findingCandidate(input.workspaceId, input.repo, f)),
  };
}
