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

/** Titles by case id, from every log given: a case worked on tonight may have been queued on an earlier night. */
export function caseTitles(lines: readonly LogLine[]): ReadonlyMap<string, string> {
  return new Map(lines.flatMap((l) => (l.event === "case.enqueued" && l.caseId !== null ? [[l.caseId, l.detail] as const] : [])));
}

/** One summary per case worked on, in first-seen order. A skipped repeat alert alone is not work on a case. */
export function summarizeCases(lines: readonly LogLine[], titles: ReadonlyMap<string, string> = new Map()): CaseSummary[] {
  const worked = lines.filter((l) => l.event !== "case.deduped");
  const ids = [...new Set(worked.map((l) => l.caseId).filter((id): id is string => id !== null))];
  return ids.map((caseId) => {
    const mine = lines.filter((l) => l.caseId === caseId);
    const { outcome, why } = outcomeOf(mine);
    const title = mine.find((l) => l.event === "case.enqueued")?.detail ?? titles.get(caseId) ?? caseId;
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
      resumes: mine.filter((l) => l.event === "case.resumed").map((l) => `${l.ts.slice(11, 16)} UTC ${l.detail}`),
    };
  });
}

export interface ReportInput {
  readonly workspaceId: string;
  readonly night: string;
  readonly lines: readonly LogLine[];
  readonly budgetUsd: number;
  /** Titles of cases queued on earlier nights. */
  readonly titles?: ReadonlyMap<string, string>;
  /** Duplicate side effects, only when something counted them (the plug-test does): never a number nobody checked. */
  readonly duplicates?: number;
  /** The GitHub `owner/repo` a case ran on, so its PR numbers link to the pull requests; unknown leaves them as text. */
  readonly repoOf?: (caseId: string) => string | undefined;
}

const GITHUB = "https://github.com/";
const PR_MENTION = /PR #(\d+)/g;

/** Each case's GitHub repo: the repo its queue entry names, else the workspace's only repo. */
export function repoLookup(
  repos: readonly { readonly name: string; readonly github: string }[],
  caseRepos: ReadonlyMap<string, string>,
): (caseId: string) => string | undefined {
  const only = repos.length === 1 ? repos[0]?.github : undefined;
  return (caseId) => {
    const name = caseRepos.get(caseId);
    return name === undefined ? only : repos.find((r) => r.name === name)?.github;
  };
}

/** Every `PR #N` as a markdown link to that pull request on GitHub, when the repo is known. */
function linkPrs(text: string, repo: string | undefined): string {
  return repo === undefined ? text : text.replace(PR_MENTION, (all, n: string) => `[${all}](${GITHUB}${repo}/pull/${n})`);
}

function section(title: string, items: readonly string[]): string[] {
  return items.length === 0 ? [] : ["", `## ${title}`, ...items.map((i) => `- ${i}`)];
}

const pr = (c: CaseSummary): string => (c.prNumber === undefined ? "" : ` → PR #${c.prNumber}`);

const NEEDS_YOU = "Needs you: ";

/** Why a parked case waits, without the words its section heading and PR link already say. */
function parkedWhy(why: string): string {
  const at = why.lastIndexOf(NEEDS_YOU);
  return at < 0 ? why : why.slice(at + NEEDS_YOU.length);
}

/** `Title: reason`, without a full stop before the colon. */
const entry = (c: CaseSummary, why: string): string => `${c.title.endsWith(".") ? c.title.slice(0, -1) : c.title}: ${why}`;

/** The report as Discord-flavoured markdown. A quiet night is one line, which is a good night. */
export function buildReport(input: ReportInput): string {
  const cases = summarizeCases(input.lines, input.titles);
  const spend = input.lines.reduce((n, l) => n + l.costUsd, 0);
  const money = spend > 0 ? `$${spend.toFixed(2)} of $${input.budgetUsd.toFixed(2)} budget` : "model spend not recorded";
  const resumes = cases.flatMap((c) => c.resumes);
  const header = [
    `# 🌙 NightCrawler: night of ${input.night} · ${input.workspaceId}`,
    `${cases.length} case(s) · ${money} · ${resumes.length} resume(s)`,
  ];
  if (cases.length === 0) {
    return [...header, "", "Nothing needed doing tonight."].join("\n");
  }
  const by = (o: CaseOutcome): CaseSummary[] => cases.filter((c) => c.outcome === o);
  const each = (list: readonly CaseSummary[], text: (c: CaseSummary) => string): string[] =>
    list.map((c) => linkPrs(text(c), input.repoOf?.(c.caseId)));
  return [
    ...header,
    ...section("❌ What went wrong", each([...by("failed"), ...by("unfinished")], (c) => `${c.title} (${c.caseId}): ${c.why}`)),
    ...section("🛡️ Security", each(by("quarantined"), (c) => `${c.caseId}: ${c.securityWhy ?? c.why}. Nothing from it ran.`)),
    ...section("⚠️ Needs you", each([...by("parked"), ...by("quarantined")], (c) => `${entry(c, parkedWhy(c.why))}${pr(c)}`)),
    ...section("✅ Fixed (guard · tests ×3 · Sonar check · SonarQube gate · eval · receipt)",
      each(by("fixed"), (c) => `${c.title}${c.culprit === undefined ? "" : ` (bisect: first bad commit ${c.culprit})`}${pr(c)}`)),
    ...section("ℹ️ Not reproduced or report-only", each([...by("not_reproduced"), ...by("report_only")], (c) => entry(c, c.why))),
    ...section("🔁 Durability", [...resumes, ...(input.duplicates === undefined ? [] : [`duplicates: ${input.duplicates}`])]),
  ].join("\n");
}
