import { CaseKindSchema, type CaseKind } from "../schemas/case.js";

/**
 * The kind a case is worked as. The Watchman opens a CI-red case as `unknown` (it can't tell a test failure from a
 * broken build), so for those the Detective's validated classification decides. A case opened with a known kind
 * keeps it, and a quarantined case keeps its opening kind whatever the Detective said: a model's answer can never
 * turn quarantined or report-only work into a code change on its own.
 */

/** Case kinds that never get a code change (docs/architecture.md §5); `unknown` stays one when nothing classified it. */
const REPORT_ONLY: ReadonlySet<CaseKind> = new Set(["flaky_test", "infra_error", "pr_review", "repo_hunt", "security_alert", "unknown"]);

export function isReportOnly(kind: CaseKind): boolean {
  return REPORT_ONLY.has(kind);
}

/** The effective kind: `classification` (when it is a valid kind) for a case opened as `unknown` and not quarantined. */
export function effectiveKind(opening: CaseKind, classification: string | undefined, quarantined: boolean): CaseKind {
  if (quarantined || opening !== "unknown" || classification === undefined) {
    return opening;
  }
  const parsed = CaseKindSchema.safeParse(classification);
  return parsed.success ? parsed.data : opening;
}

/** The journal line for a kind the Detective decided. */
export function kindChange(from: CaseKind, to: CaseKind): string {
  return `kind: ${from} -> ${to} (from the Detective)`;
}

export const KIND_CHANGED_EVENT = "case.kind_changed";
