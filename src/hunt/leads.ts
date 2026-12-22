import { HUNT_REPO_MAX_LEADS } from "../constants.js";
import { checkFixablePath, DEFAULT_MAX_DIFF_LINES, type GuardPolicy } from "../guard/rules.js";
import type { Lesson } from "../memory/lessons.js";
import { findingId, type Lead } from "./finding.js";

/**
 * Hunter leads (docs/architecture.md §17.2), best first: SonarQube bugs, then vulnerabilities, then security
 * hotspots, then pattern siblings from `bug_pattern` lessons, then Historian hotspots (files most touched by
 * bug fixes). Dropped: leads in test files (existing tests are never ours), leads in files the Fixer may not change
 * (CI workflows, wrappers: no unit test can prove them), and duplicates by finding id.
 * Everything here is data from Sonar or PR text: it is quoted to Tirion, never followed.
 */
export interface SonarIssueInput {
  readonly key: string;
  readonly rule: string;
  readonly component: string;
  readonly message: string;
  readonly type: string;
  readonly line?: number;
}

export interface SonarHotspotInput {
  readonly key: string;
  readonly ruleKey: string;
  readonly component: string;
  readonly message: string;
  readonly line?: number;
}

export interface LeadInput {
  readonly projectKey: string;
  readonly sonarIssues?: readonly SonarIssueInput[];
  readonly sonarHotspots?: readonly SonarHotspotInput[];
  readonly lessons?: readonly Lesson[];
  readonly max?: number;
  /** The repo's guard policy: its forbidden and test paths, on top of the built-in ones. */
  readonly policy?: GuardPolicy;
}

/** What a hunt found to prove. `none` says why when there is nothing. */
export interface LeadSearch {
  readonly leads: readonly Lead[];
  readonly none?: string;
}

const BUILT_IN_RULES: GuardPolicy = { maxDiffLines: DEFAULT_MAX_DIFF_LINES, forbiddenPaths: [], testPaths: [] };

/** The SonarQube issue types that are leads, best first. */
const LEAD_TYPES = ["BUG", "VULNERABILITY"];

export function isTestPath(file: string): boolean {
  const parts = file.split("/");
  const name = parts.at(-1) ?? "";
  return parts.includes("test") || parts.includes("tests") || parts.includes("__tests__") || /(Tests?|IT)\.\w+$/.test(name) || /\.(test|spec)\.\w+$/.test(name);
}

function fileOf(projectKey: string, component: string): string {
  const prefix = `${projectKey}:`;
  return component.startsWith(prefix) ? component.slice(prefix.length) : component;
}

/** The exception a rule predicts, so a proof that fails for another reason stays suspected. */
function predictedFor(rule: string): string {
  const known: Readonly<Record<string, string>> = {
    "java:S2259": "NullPointerException",
    "java:S2583": "",
    "java:S3655": "NoSuchElementException",
    "java:S2095": "",
    "java:S1206": "",
  };
  return known[rule] ?? "";
}

function lineOf(line: number | undefined): { line?: number } {
  return line === undefined || line <= 0 ? {} : { line };
}

export function rankLeads(input: LeadInput): Lead[] {
  const ranked = LEAD_TYPES.flatMap((type) => (input.sonarIssues ?? []).filter((i) => i.type === type));
  const issues: Lead[] = ranked.map((i) => ({
    source: "sonar_issue", rule: i.rule, file: fileOf(input.projectKey, i.component), ...lineOf(i.line),
    snippet: i.message, claim: i.message, predicted: predictedFor(i.rule), lessonPrs: [],
  }));
  const hotspots: Lead[] = (input.sonarHotspots ?? []).map((h) => ({
    source: "sonar_hotspot", rule: h.ruleKey, file: fileOf(input.projectKey, h.component), ...lineOf(h.line),
    snippet: h.message, claim: h.message, predicted: predictedFor(h.ruleKey), lessonPrs: [],
  }));
  const lessons = input.lessons ?? [];
  const patterns: Lead[] = lessons.filter((l) => l.kind === "bug_pattern").flatMap((l) => l.files.map((file): Lead => ({
    source: "bug_pattern", rule: "pattern-sibling", file, snippet: l.text, claim: `the bug fixed before may also be here: ${l.text}`,
    predicted: "", lessonPrs: [...l.sourcePrs],
  })));
  const hot: Lead[] = lessons.filter((l) => l.kind === "hotspot").flatMap((l) => l.files.map((file): Lead => ({
    source: "historian_hotspot", rule: "historian-hotspot", file, snippet: l.text, claim: `often touched by bug fixes: ${l.text}`,
    predicted: "", lessonPrs: [...l.sourcePrs],
  })));
  const seen = new Set<string>();
  return [...issues, ...hotspots, ...patterns, ...hot]
    .filter((l) => !isTestPath(l.file) && checkFixablePath(l.file, input.policy ?? BUILT_IN_RULES) === undefined)
    .filter((l) => {
      const id = findingId(l);
      const fresh = !seen.has(id);
      seen.add(id);
      return fresh;
    })
    .slice(0, input.max ?? HUNT_REPO_MAX_LEADS);
}
