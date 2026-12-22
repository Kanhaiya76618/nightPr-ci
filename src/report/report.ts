import { KIND_CHANGED_EVENT } from "../investigate/effective-kind.js";
import type { LogLine } from "../log/night-log.js";

/**
 * The morning report (morning-report skill). Every number and fact comes from the night log, never from a
 * model. Order: header, what went wrong, security, needs you, fixed, durability.
 */
export type CaseOutcome = "fixed" | "parked" | "quarantined" | "failed" | "not_reproduced" | "report_only" | "unfinished";

export interface CaseSummary {
  readonly caseId: string;
  readonly title: string;
  readonly outcome: CaseOutcome;
  readonly why: string;
  readonly prNumber?: number;
  readonly culprit?: string;
  readonly securityWhy?: string;
  /** `kind: unknown -> test_failure (from the Detective)`, when the Detective settled the kind. */
  readonly kindChange?: string;
  readonly resumes: readonly string[];
}

const PR_PREFIX = "PR #";

function prNumberOf(text: string): number | undefined {
  const at = text.indexOf(PR_PREFIX);
  if (at < 0) {
    return undefined;
  }
  let end = at + PR_PREFIX.length;
  while (end < text.length && text.charCodeAt(end) >= 48 && text.charCodeAt(end) <= 57) {
    end += 1;
  }
  const n = Number(text.slice(at + PR_PREFIX.length, end));
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function outcomeOf(lines: readonly LogLine[]): { outcome: CaseOutcome; why: string } {
  const failed = lines.findLast((l) => l.event === "case.failed");
  const deliver = lines.findLast((l) => l.event === "narrate" && l.stage === "deliver");
  if (deliver === undefined) {
    return failed === undefined ? { outcome: "unfinished", why: "still running" } : { outcome: "failed", why: failed.detail };
  }
  const why = deliver.why ?? deliver.detail;
  if (why.startsWith("quarantined")) {
    return { outcome: "quarantined", why };
  }
  if (why.startsWith("could not reproduce")) {
    return { outcome: "not_reproduced", why };
  }
  if (why.includes("merged into")) {
    return { outcome: "fixed", why };
  }
  return why.includes("stays a draft") || why.startsWith("fix parked") ? { outcome: "parked", why } : { outcome: "report_only", why };
}

/** One summary per case in the log, in first-seen order. */
export function summarizeCases(lines: readonly LogLine[]): CaseSummary[] {
  const ids = [...new Set(lines.map((l) => l.caseId).filter((id): id is string => id !== null))];
  return ids.map((caseId) => {
    const mine = lines.filter((l) => l.caseId === caseId);
    const { outcome, why } = outcomeOf(mine);
    const title = mine.find((l) => l.event === "case.enqueued")?.detail ?? caseId;
    const bisect = mine.find((l) => l.event === "narrate" && l.what?.startsWith("Night Bisect: first bad commit") === true);
    const screen = mine.find((l) => l.event === "narrate" && l.stage === "screen");
    const pr = mine.map((l) => prNumberOf(l.what ?? "") ?? prNumberOf(l.why ?? "")).find((n) => n !== undefined);
    const kindChange = mine.findLast((l) => l.event === KIND_CHANGED_EVENT)?.detail;
    return {
      caseId,
      title: kindChange === undefined ? title : `${title} (${kindChange})`,
      ...(kindChange === undefined ? {} : { kindChange }),
      outcome,
      why,
      ...(pr === undefined ? {} : { prNumber: pr }),
      ...(bisect?.what === undefined ? {} : { culprit: bisect.what.split(" ").at(-1) ?? "" }),
      ...(screen !== undefined && screen.what !== "Screen verdict: clear" ? { securityWhy: `${screen.what ?? ""}: ${screen.why ?? ""}` } : {}),
      resumes: mine.filter((l) => l.event === "case.resumed").map((l) => `${l.ts.slice(11, 16)} ${l.detail}`),
    };
  });
}

export interface ReportInput {
  readonly workspaceId: string;
  readonly night: string;
  readonly lines: readonly LogLine[];
  readonly budgetUsd: number;
  /** Duplicate side effects counted for the night (0 expected). */
  readonly duplicates: number;
}

function section(title: string, items: readonly string[]): string[] {
  return items.length === 0 ? [] : ["", title, ...items.map((i) => `  • ${i}`)];
}

const pr = (c: CaseSummary): string => (c.prNumber === undefined ? "" : ` → PR #${c.prNumber}`);

/** The report as Discord-flavoured markdown. A quiet night is one line, which is a good night. */
export function buildReport(input: ReportInput): string {
  const cases = summarizeCases(input.lines);
  const spend = input.lines.reduce((n, l) => n + l.costUsd, 0);
  const resumes = cases.flatMap((c) => c.resumes);
  const header = [
    `🌙 NightCrawler: night of ${input.night} · ${input.workspaceId}`,
    `${cases.length} case(s) · $${spend.toFixed(2)} of $${input.budgetUsd.toFixed(2)} budget · ${resumes.length} resume(s)`,
  ];
  if (cases.length === 0) {
    return [...header, "", "Nothing needed doing tonight."].join("\n");
  }
  const by = (o: CaseOutcome): CaseSummary[] => cases.filter((c) => c.outcome === o);
  return [
    ...header,
    ...section("❌ What went wrong", [...by("failed"), ...by("unfinished")].map((c) => `${c.title} (${c.caseId}): ${c.why}`)),
    ...section("🛡️ Security", by("quarantined").map((c) => `${c.caseId}: ${c.securityWhy ?? c.why}. Nothing from it ran.`)),
    ...section("⚠️ Needs you", [...by("parked"), ...by("quarantined")].map((c) => `${c.title}: ${c.why}${pr(c)}`)),
    ...section("✅ Fixed (guard · tests ×3 · Sonar check · SonarQube gate · eval · receipt)",
      by("fixed").map((c) => `${c.title}${c.culprit === undefined ? "" : ` (bisect: first bad commit ${c.culprit})`}${pr(c)}`)),
    ...section("ℹ️ Not reproduced or report-only", [...by("not_reproduced"), ...by("report_only")].map((c) => `${c.title}: ${c.why}`)),
    ...section("🔁 Durability", [...resumes, `duplicates: ${input.duplicates}`]),
  ].join("\n");
}
