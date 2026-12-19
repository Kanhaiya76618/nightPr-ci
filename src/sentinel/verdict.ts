import type { SentinelFinding, Severity } from "./types.js";

export type Verdict = "clear" | "caution" | "quarantine";

const RANK: Readonly<Record<Severity, number>> = { info: 0, caution: 1, quarantine: 2 };

/** The verdict is the worst finding: info is clear, caution is caution, quarantine is quarantine. */
export function worstVerdict(findings: readonly SentinelFinding[]): Verdict {
  const worst = findings.reduce((max, f) => Math.max(max, RANK[f.severity]), 0);
  if (worst === RANK.quarantine) {
    return "quarantine";
  }
  return worst === RANK.caution ? "caution" : "clear";
}
