import { z } from "zod";
import type { SonarCloudClient } from "./sonar-cloud.js";

/**
 * The SonarQube issue a `sonar_issue` case is about. The open issue is the proof that there is something to fix, so
 * it is read again from SonarQube when the case runs (it may have been closed since the Watchman saw it). Its text
 * is data: shown and quoted, never followed.
 */
export const SonarIssueRefSchema = z.strictObject({
  key: z.string().min(1),
  rule: z.string().min(1),
  /** Path in the repository. */
  file: z.string().min(1),
  line: z.number().int().positive().optional(),
  message: z.string(),
  /** CODE_SMELL, VULNERABILITY or BUG. */
  type: z.string(),
});
export type SonarIssueRef = z.infer<typeof SonarIssueRefSchema>;

export const SonarIssueLookupSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("open"), issue: SonarIssueRefSchema }),
  z.strictObject({ status: z.literal("closed"), reason: z.string() }),
]);
export type SonarIssueLookup = z.infer<typeof SonarIssueLookupSchema>;

const AnswerSchema = z.object({
  issues: z.array(z.object({
    key: z.string(), rule: z.string(), component: z.string(), line: z.number().int().positive().optional(),
    message: z.string(), type: z.string(), status: z.string(),
  })),
});
const OPEN = new Set(["OPEN", "CONFIRMED", "REOPENED"]);

export interface SonarIssueQuery {
  readonly projectKey: string;
  readonly organization: string;
  readonly issueKey: string;
}

export async function readSonarIssue(client: SonarCloudClient, q: SonarIssueQuery): Promise<SonarIssueLookup> {
  const params = new URLSearchParams({ issues: q.issueKey, organization: q.organization });
  const answer = AnswerSchema.parse(await client.get(`/api/issues/search?${params.toString()}`));
  const prefix = `${q.projectKey}:`;
  const found = answer.issues.find((i) => i.key === q.issueKey && i.component.startsWith(prefix));
  if (found === undefined) {
    return { status: "closed", reason: `SonarQube has no issue ${q.issueKey} in ${q.projectKey}` };
  }
  if (!OPEN.has(found.status)) {
    return { status: "closed", reason: `SonarQube says ${found.status}` };
  }
  return {
    status: "open",
    issue: {
      key: found.key, rule: found.rule, file: found.component.slice(prefix.length),
      ...(found.line === undefined ? {} : { line: found.line }), message: found.message, type: found.type,
    },
  };
}

/** SonarQube's BUG type is a real bug: proof-first applies, so it needs a failing test and not only the issue. */
export function needsFailingTest(issue: SonarIssueRef): boolean {
  return issue.type === "BUG";
}

/** The issue as text for the Detective, the Fixer and the case page. */
export function describeSonarIssue(issue: SonarIssueRef): string {
  return [
    `Open SonarQube issue ${issue.key} (${issue.type})`,
    `rule: ${issue.rule}`,
    `file: ${issue.file}${issue.line === undefined ? "" : `:${issue.line}`}`,
    `message: ${issue.message}`,
  ].join("\n");
}
