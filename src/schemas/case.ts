import { z } from "zod";
import { PROOF_CLAIM_MAX_CHARS, PROOF_CONTENT_MAX_CHARS, PROOF_PATH_MAX_CHARS, PROOF_RULE_MAX_CHARS } from "../constants.js";
import { IdSchema } from "./config.js";

export const STAGES = ["trigger", "screen", "reproduce", "investigate", "change", "verify", "deliver"] as const;
export type StageName = (typeof STAGES)[number];

export const StageStatusSchema = z.enum(["pending", "running", "done", "needs_person", "failed", "skipped"]);
export type StageStatus = z.infer<typeof StageStatusSchema>;

export const CaseKindSchema = z.enum([
  "compile_error",
  "test_failure",
  "flaky_test",
  "dependency_break",
  "sonar_issue",
  "pr_review",
  /** The nightly repo bug hunt on the default branch: its confirmed findings become `repo_bug` cases. */
  "repo_hunt",
  "repo_bug",
  "security_alert",
  "infra_error",
  "unknown",
]);
export type CaseKind = z.infer<typeof CaseKindSchema>;

/** A signature field: plain JSON values only (queue payloads are JSON). */
export const SignatureValueSchema = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);
export type SignatureFields = Readonly<Record<string, z.infer<typeof SignatureValueSchema>>>;

export const CaseIdSchema = z.string().regex(/^[0-9a-f]{12}$/, "a case id is 12 hex chars");

/**
 * The proof a `repo_bug` case carries from the hunt: the new test that failed on the code, kept as the fix's regression
 * test. Size-limited (it rides in the queue payload) and never part of the case's fingerprint.
 */
export const ProofSchema = z.strictObject({
  findingId: z.string().regex(/^[0-9a-f]{40}$/),
  rule: z.string().min(1).max(PROOF_RULE_MAX_CHARS),
  claim: z.string().min(1).max(PROOF_CLAIM_MAX_CHARS),
  testPath: z.string().min(1).max(PROOF_PATH_MAX_CHARS),
  content: z.string().min(1).max(PROOF_CONTENT_MAX_CHARS),
});
export type Proof = z.infer<typeof ProofSchema>;

/** What the queue item carries. Never a secret: queue events and checkpoints are plain text. */
export const CasePayloadSchema = z.strictObject({
  caseId: CaseIdSchema,
  workspaceId: IdSchema,
  repo: IdSchema,
  kind: CaseKindSchema,
  title: z.string().min(1),
  night: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  replayDir: z.string().min(1).optional(),
  /** Live cases: the recorded signature fields the case id was fingerprinted from (SPEC §7). */
  signature: z.record(z.string(), SignatureValueSchema).optional(),
  /** Live cases: what the case is about on the target (a branch, its head SHA, a PR number). */
  target: z
    .strictObject({
      ref: z.string().min(1),
      sha: z.string().regex(/^[0-9a-f]{40}$/).optional(),
      prNumber: z.number().int().positive().optional(),
      /** The red CI run the case came from (shown with a link; not part of the fingerprint). */
      ciRunId: z.number().int().positive().optional(),
      ciRunUrl: z.string().url().optional(),
    })
    .optional(),
  /** A restart (`restart-from`): this stage and every later one run again, in a fresh epoch per stage. */
  restart: z.strictObject({ fromStage: z.enum(STAGES), count: z.number().int().positive() }).optional(),
  /** `repo_bug` cases: the hunt's proof test (absent on payloads queued before proofs were carried). */
  proof: ProofSchema.optional(),
});
export type CasePayload = z.infer<typeof CasePayloadSchema>;

/** The stage tools' common output, checkpointed by the workflow. */
export const StageOutputSchema = z.object({
  stage: z.enum(STAGES),
  status: StageStatusSchema,
  why: z.string(),
  steps: z.number().int().min(0),
  replayedSteps: z.number().int().min(0),
});
export type StageOutput = z.infer<typeof StageOutputSchema>;

/** One build + test run in the sandbox. */
export const TestRunSchema = z.strictObject({
  exitCode: z.number().int(),
  failingTests: z.array(z.string()),
  durationMs: z.number().int().min(0),
  timedOut: z.boolean().default(false),
  /** Surefire results were in the output ("Tests run:" or failing test ids). Absent on older runs. */
  ranTests: z.boolean().optional(),
  /** When no test ran: the last output lines, as the reason. */
  reason: z.string().optional(),
  /** When no test ran: the artifacts the offline build said it was missing, `g:a:v[:type[:classifier]]` (self-heal fetches them). */
  missingArtifacts: z.array(z.string()).optional(),
  /** A failing run: the useful part of its output (Surefire summary and failure blocks), for failing-output.txt. */
  excerpt: z.string().optional(),
});
export type TestRun = z.infer<typeof TestRunSchema>;

export const BisectCommitSchema = z.strictObject({
  sha: z.string().min(7),
  author: z.string(),
  message: z.string(),
  files: z.array(z.string()),
});
export type BisectCommit = z.infer<typeof BisectCommitSchema>;

/** A recorded case for keyless replay (`replays/<ws>/<repo>/case.json`). The Screen input is `screen.json`. */
export const ReplayCaseSchema = z.strictObject({
  kind: CaseKindSchema,
  title: z.string().min(1),
  signature: z.record(z.string(), z.unknown()),
  reproduce: z.strictObject({ runs: z.array(TestRunSchema).min(1), excerpt: z.string() }),
  /** Night Bisect: commits after the last green one (oldest first) and each one's recorded probe result. */
  bisect: z
    .strictObject({
      maxProbes: z.number().int().positive(),
      commits: z.array(BisectCommitSchema),
      results: z.record(z.string(), z.enum(["good", "bad"])),
    })
    .optional(),
  verify: z.strictObject({
    runs: z.array(TestRunSchema).min(1),
    /** Recorded Gate 4 and Gate 5 answers; without them the gates are `skipped` and `timed_out`. */
    sonar: z.strictObject({ status: z.enum(["passed", "failed", "skipped"]), reason: z.string() }).optional(),
    cloudGate: z.strictObject({ status: z.enum(["passed", "failed", "timed_out"]), reason: z.string() }).optional(),
  }),
});
export type ReplayCase = z.infer<typeof ReplayCaseSchema>;

/** The fields we read from Tirion's `--format result-json` (docs/research.md §3). */
export const TirionResultSchema = z.object({
  final_text: z.string().default(""), // absent when a session fails before any model text
  outcome: z.object({ status: z.string() }),
  exit_classification: z.enum([
    "success",
    "incomplete",
    "failure",
    "permission_fail",
    "structured_output_invalid",
    "budget_cap",
    "connection_lost",
    "cancelled",
  ]),
  session_id: z.string(),
  usage: z.object({ session: z.record(z.string(), z.unknown()).optional() }).optional(),
});
/** `stderr_tail` is ours, not Tirion's (the schema drops one in its JSON): the masked last stderr lines of a non-zero exit. */
export type TirionResult = z.infer<typeof TirionResultSchema> & { readonly stderr_tail?: string };

/** The ChangeSet comes from `git diff --numstat` in the worktree, never from Tirion's summary. */
export const ChangeSetSchema = z.strictObject({
  baseSha: z.string().min(7),
  headSha: z.string().min(7),
  files: z.array(
    z.strictObject({
      path: z.string(),
      added: z.number().int(),
      removed: z.number().int(),
      status: z.enum(["A", "M", "D"]).optional(),
      addedLines: z.array(z.string()).optional(),
    }),
  ),
});
export type ChangeSet = z.infer<typeof ChangeSetSchema>;

export const DiagnosisSchema = z.strictObject({
  classification: CaseKindSchema,
  why: z.string().min(1),
  evidence: z.array(z.string()),
});
export type Diagnosis = z.infer<typeof DiagnosisSchema>;
