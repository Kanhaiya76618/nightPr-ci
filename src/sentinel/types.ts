import { z } from "zod";

/** What Screen looks at: the new commit range, read from the bare mirror and the GitHub API (data only). */
export const CommitSchema = z.strictObject({
  sha: z.string().regex(/^[0-9a-f]{7,40}$/),
  message: z.string(),
  /** GitHub login of the author; null when the email is linked to no account. */
  authorLogin: z.string().nullable(),
  authorName: z.string(),
  verification: z.strictObject({ verified: z.boolean(), reason: z.string() }),
});
export type Commit = z.infer<typeof CommitSchema>;

export const ChangedFileSchema = z.strictObject({
  path: z.string().min(1),
  status: z.enum(["A", "M", "D"]),
  added: z.array(z.string()),
  /** True for files git reports as binary. */
  binary: z.boolean().default(false),
});
export type ScreenFile = z.infer<typeof ChangedFileSchema>;

export const CoordinateSchema = z.strictObject({
  ecosystem: z.enum(["Maven", "npm"]),
  /** Maven: `groupId:artifactId`. */
  name: z.string().min(1),
  version: z.string().min(1),
});
export type Coordinate = z.infer<typeof CoordinateSchema>;

export const ScreenInputSchema = z.strictObject({
  /** `owner/name` of the repository the commits claim to belong to. */
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  baseSha: z.string().min(7),
  headSha: z.string().min(7),
  commits: z.array(CommitSchema),
  files: z.array(ChangedFileSchema),
  dependencies: z.strictObject({ before: z.array(CoordinateSchema), after: z.array(CoordinateSchema) }),
  texts: z.array(z.strictObject({ source: z.enum(["pr_title", "pr_body", "commit_message", "comment"]), ref: z.string(), text: z.string() })),
});
export type ScreenInput = z.infer<typeof ScreenInputSchema>;

export type Severity = "info" | "caution" | "quarantine";
export type CheckId = "identity" | "imposter_commit" | "tripwire" | "exfiltration" | "secret_added" | "dependency" | "prompt_injection";

/** One finding. `detail` never carries a secret value or exploit text. */
export interface SentinelFinding {
  readonly check: CheckId;
  readonly severity: Severity;
  readonly detail: string;
  readonly commit?: string;
  readonly path?: string;
  /** Prompt injection: the case's model steps lose every write tool. */
  readonly untrustedText?: boolean;
  /** Dependency held a night (too new, or OSV unreachable). */
  readonly held?: boolean;
}

export interface SentinelContext {
  readonly maintainers: readonly { readonly login: string; readonly name?: string }[];
  /** Logins that have authored commits here before. */
  readonly knownAuthors: readonly string[];
  readonly requireSignedCommits: boolean;
  readonly dependencyCooldownHours: number;
  readonly now: Date;
}

/** A redacted gitleaks result: file, rule and line, never the secret or the matching text. */
export interface LeakFinding {
  readonly file: string;
  readonly rule: string;
  readonly line: number;
  readonly commit: string;
}

/** The outside world Screen needs, so checks are testable with recorded answers. */
export interface SentinelPorts {
  /** Is `sha` reachable from a branch or tag of `repo` (in our bare mirror)? undefined: can't tell. */
  readonly reachable: (repo: string, sha: string) => Promise<boolean | undefined>;
  /** gitleaks over base..head, already redacted. */
  readonly scanSecrets: (baseSha: string, headSha: string) => Promise<readonly LeakFinding[]>;
  /** OSV querybatch: vulnerability ids per coordinate, in order. Throws when OSV can't be reached. */
  readonly osv: (coords: readonly Coordinate[]) => Promise<readonly (readonly string[])[]>;
  /** Publish time of a version; undefined when unknown (treated as too new: fail closed). */
  readonly publishedAt: (coord: Coordinate) => Promise<Date | undefined>;
}
