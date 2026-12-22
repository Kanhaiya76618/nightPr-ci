import {
  createOmegaEvidenceProofReceipt,
  createPromotionLedger,
  decidePromotion,
  type JsonObject,
  type OmegaEvidenceProofReceipt,
} from "@future-agi/omega-core";
import { createGroundTruthReceipt, type GroundTruthCheckInput } from "@future-agi/omega-memory";
import { mkdirSync } from "node:fs";
import path from "node:path";

/** The result of one Verify gate. */
export interface GateResult {
  readonly id: "guard" | "tests_x3" | "witness" | "sonar_check" | "sonar_issue" | "cloud_gate" | "eval";
  readonly status: "passed" | "failed" | "skipped";
  readonly detail: string;
  /** The fix can't be promoted without this gate's answer: skipped, it parks the case for a person. */
  readonly required?: boolean;
}

/** A gate that had to answer and didn't. */
export function isUnanswered(g: GateResult): boolean {
  return g.status === "skipped" && g.required === true;
}

export interface PromotionOutcome {
  readonly decision: "promote" | "reject" | "needs_human" | string;
  readonly reason: string;
  readonly receipt: OmegaEvidenceProofReceipt;
  readonly decisionId: string;
}

/** The oracle behind each gate, so Omega's kernel knows what kind of evidence it holds. */
const ORACLE: Readonly<Record<GateResult["id"], GroundTruthCheckInput["oracleKind"]>> = {
  guard: "static_analysis",
  tests_x3: "execution",
  witness: "execution",
  sonar_check: "static_analysis",
  sonar_issue: "static_analysis",
  cloud_gate: "external",
  eval: "custom",
};

/** The id our Verifier signs evidence with; the fixer (Tirion) is a different producer. */
export const VERIFIER_ID = "nightcrawler-verifier";

/**
 * Build the Omega proof receipt from the gates, ask `decidePromotion`, and record the decision in the
 * workspace's hash-chained promotion ledger. A skipped gate is recorded as skipped, never as passed. The
 * producer is Tirion and the verifier is ours, so the kernel can refuse self-graded evidence.
 */
export function decide(input: {
  readonly ledgerFile: string;
  readonly caseId: string;
  readonly branch: string;
  readonly gates: readonly GateResult[];
  readonly metadata?: JsonObject;
}): PromotionOutcome {
  const subject = { kind: "code", id: `case-${input.caseId}`, ref: input.branch };
  // A skipped gate decides nothing: it stays in the proof receipt as skipped, but isn't evidence either way. A skipped
  // gate that is required goes to the kernel as skipped, which it reads as insufficient evidence: never a promotion.
  const checks: GroundTruthCheckInput[] = input.gates.filter((g) => g.status !== "skipped" || isUnanswered(g)).map((g) => ({
    id: g.id,
    status: g.status,
    assertions: [g.detail],
    oracleKind: ORACLE[g.id],
    trustTier: g.id === "tests_x3" ? "strong" : "medium",
  }));
  const groundTruth = createGroundTruthReceipt({
    subject,
    verifier: { id: VERIFIER_ID, kind: "execution", trustTier: "strong", independent: true },
    checks,
  });
  const receipt = createOmegaEvidenceProofReceipt({
    surface: "nightcrawler-verify",
    subject,
    checks: input.gates.map((g) => ({ id: g.id, status: g.status, assertions: [g.detail] })),
    ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
  });
  const decision = decidePromotion({
    subject,
    producer: { id: "tirion", kind: "tool", name: "Tirion (Fixer)" },
    receipts: [groundTruth],
    proofReceiptRefs: [`receipt:${input.caseId}`],
    decidedBy: VERIFIER_ID,
  });
  mkdirSync(path.dirname(input.ledgerFile), { recursive: true });
  const ledger = createPromotionLedger(() => new Date().toISOString(), { filePath: input.ledgerFile });
  try {
    ledger.record(decision);
  } finally {
    ledger.close?.();
  }
  return { decision: decision.decision, reason: decision.reason, receipt, decisionId: decision.id };
}
