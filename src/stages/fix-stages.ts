import type { JsonObject } from "@future-agi/omega-core";
import { checkChangeSet } from "../guard/rules.js";
import { nightBisect } from "../investigate/bisect.js";
import { ChangeSetSchema, DiagnosisSchema, type CaseKind, type Diagnosis } from "../schemas/case.js";
import { caseBranch } from "../tools/github-port.js";
import { buildFixTask } from "../tools/tirion.js";
import { LessonSchema, learnedFrom, lessonsForPrompt, type Lesson } from "../memory/lessons.js";
import type { CaseContext } from "./context.js";
import { huntPr } from "./hunt-stage.js";
import { runStageEpoch } from "./stage-epoch.js";
import { auditDiffRecheck, narrate, optString, output, quarantined, requireScreened, type StageArgs } from "./stage-util.js";

/** Case kinds that never get a code change (docs/architecture.md §5). */
const REPORT_ONLY: ReadonlySet<CaseKind> = new Set(["flaky_test", "infra_error", "pr_review", "repo_hunt", "security_alert", "unknown"]);
/** Case kinds the Hunter works on (proof tests) instead of a fix. */
export const HUNT_KINDS: ReadonlySet<CaseKind> = new Set(["pr_review", "repo_hunt"]);

/** The Detective answers in JSON; anything that isn't a valid Diagnosis fails the stage. */
export function parseDiagnosis(raw: string | undefined): Diagnosis {
  const text = (raw ?? "").trim();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("the Detective's answer is not JSON");
  }
  return DiagnosisSchema.parse(json);
}

/**
 * Investigate, second half: check the Detective's typed Diagnosis, then run Night Bisect when the commits
 * since the last green one are known (one journaled activity per probe).
 */
export async function investigate(ctx: CaseContext, args: StageArgs): Promise<JsonObject> {
  const diagnosis = parseDiagnosis(optString(args["diagnosis"]));
  narrate(ctx, "investigate", `Classified as ${diagnosis.classification}`, diagnosis.why,
    { type: "log", ref: "reproduce/test-run-1", ...(diagnosis.evidence[0] === undefined ? {} : { excerpt: diagnosis.evidence[0] }) });
  const range = ctx.ports.bisect;
  if (range === undefined || range.commits.length === 0) {
    return output("investigate", "done", `${diagnosis.why} (no green baseline: bisect skipped)`, undefined, { diagnosis: JSON.stringify(diagnosis), culpritSha: "" });
  }
  const result = await nightBisect(ctx, range, ctx.ports.probe);
  const culprit = result.culprit;
  if (culprit === undefined) {
    narrate(ctx, "investigate", "Night Bisect stopped without a culprit", `probe budget of ${range.maxProbes} used`, "bisect");
  } else {
    narrate(ctx, "investigate", `Night Bisect: first bad commit ${culprit.sha.slice(0, 7)}`,
      `found in ${result.probes.length} probe(s): "${culprit.message}"`, { type: "file", ref: culprit.files.join(", ") });
  }
  return output("investigate", "done", diagnosis.why, undefined, {
    diagnosis: JSON.stringify(diagnosis),
    culpritSha: culprit?.sha ?? "",
    probes: result.probes.length,
  });
}

/**
 * Change (Fixer): Tirion writes the fix in the case worktree; the ChangeSet comes from git; then the guard
 * re-checks it whatever Tirion said. A refused diff parks the case for a person instead of going on.
 */
export async function change(ctx: CaseContext, args: StageArgs): Promise<JsonObject> {
  // A PR under review gets the Hunter (proof tests) instead of a fix.
  return !quarantined(args) && HUNT_KINDS.has(ctx.payload.kind) && ctx.ports.hunt !== undefined ? huntPr(ctx, args) : fix(ctx, args);
}

async function fix(ctx: CaseContext, args: StageArgs): Promise<JsonObject> {
  const none = { headSha: "", diffLines: 0, findings: "" };
  if (quarantined(args) || REPORT_ONLY.has(ctx.payload.kind) || args["outcome"] === "flaky") {
    return output("change", "skipped", "not needed for this case", undefined, none);
  }
  await requireScreened(ctx, "change", args, "run_tirion");
  const diagnosis = parseDiagnosis(optString(args["diagnosis"]));
  const culprit = ctx.ports.bisect?.commits.find((c) => c.sha === optString(args["culpritSha"]));
  const lessons = await recallFor(ctx, `${diagnosis.why} ${(culprit?.files ?? []).join(" ")}`);
  const task = buildFixTask({
    title: ctx.payload.title, kind: ctx.payload.kind, why: diagnosis.why, evidence: diagnosis.evidence,
    failingOutput: ctx.ports.failingOutput, ...(culprit === undefined ? {} : { culprit }), lessons: lessonsForPrompt(lessons),
  });
  const epoch = await runStageEpoch(ctx, "change", [
    {
      id: "tirion-run",
      kind: "activity",
      run: async () => {
        const result = await ctx.ports.runFixer(task);
        if (result.exit_classification !== "success") {
          throw new Error(`Tirion ended with ${result.exit_classification}`);
        }
        return { sessionId: result.session_id, exit: result.exit_classification };
      },
    },
    { id: "read-changeset", kind: "activity", run: async () => JSON.parse(JSON.stringify(await ctx.ports.readChangeSet())) as JsonObject },
  ]);
  const changeSet = ChangeSetSchema.parse(epoch.results["read-changeset"]);
  const branch = caseBranch(ctx.payload.caseId);
  const violations = checkChangeSet(changeSet, branch, ctx.policy);
  const diffLines = changeSet.files.reduce((n, f) => n + f.added + f.removed, 0);
  await auditDiffRecheck(ctx, violations);
  if (violations.length > 0) {
    const why = `guard refused Tirion's diff: ${violations.map((v) => `${v.rule}${v.path === undefined ? "" : ` (${v.path})`}`).join(", ")}`;
    narrate(ctx, "change", "Fix parked for a person", why, "guard/diff_recheck");
    return output("change", "needs_person", why, epoch, none);
  }
  const why = `Tirion changed ${changeSet.files.length} file(s), ${diffLines} lines, for: ${diagnosis.why}`;
  const first = lessons[0];
  narrate(ctx, "change", `Fix written on ${branch}`, why,
    first === undefined ? "tirion-result.json" : { type: "lesson", ref: `PR #${first.sourcePrs.join(", #")}`, excerpt: first.text });
  return output("change", "done", why, epoch, {
    headSha: changeSet.headSha,
    diffLines,
    learnedFrom: learnedFrom(lessons),
    lessons: JSON.stringify(lessons),
    suspectFiles: JSON.stringify(culprit?.files ?? []),
  });
}

/** Top lessons from the Historian's memory; none when the store is empty or unavailable. */
async function recallFor(ctx: CaseContext, query: string): Promise<Lesson[]> {
  const found = (await ctx.ports.recallLessons?.(query)) ?? [];
  return found.map((l) =>
    LessonSchema.parse({
      kind: l.kind, text: l.text, files: l.files, sourcePrs: l.sourcePrs, confidence: l.confidence, status: l.status,
      ...(l.expiresAt === undefined ? {} : { expiresAt: l.expiresAt }),
    }),
  );
}
