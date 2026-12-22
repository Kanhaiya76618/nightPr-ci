import type { JsonObject } from "@future-agi/omega-core";
import { caseProof, caseViolations, proofBeforeFix } from "./bug-proof.js";
import { nightBisect } from "../investigate/bisect.js";
import type { z } from "zod";
import { CaseKindSchema, ChangeSetSchema, DiagnosisSchema, type CaseKind, type Diagnosis } from "../schemas/case.js";
import { caseBranch } from "../tools/github-port.js";
import { buildFixTask, tirionFailure } from "../tools/tirion.js";
import { LessonSchema, learnedFrom, lessonsForPrompt, type Lesson } from "../memory/lessons.js";
import type { CaseContext } from "./context.js";
import { currentFailingOutput } from "./early-stages.js";
import { huntPr } from "./hunt-stage.js";
import { runStageEpoch } from "./stage-epoch.js";
import { auditDiffRecheck, kindOf, narrate, optString, output, quarantined, requireScreened, sonarIssueOf, type StageArgs } from "./stage-util.js";
import { effectiveKind, isReportOnly, KIND_CHANGED_EVENT, kindChange } from "../investigate/effective-kind.js";
import { CASE_META_EVENT, metaDetail } from "../store/case-meta.js";

/** Case kinds the Hunter works on (proof tests) instead of a fix. */
export const HUNT_KINDS: ReadonlySet<CaseKind> = new Set(["pr_review", "repo_hunt"]);

/**
 * The first balanced `{...}` in a text (a ```json fence or words around it are skipped), braces inside JSON strings
 * ignored. Scanned by hand, never with a regex. Undefined when there is none.
 */
export function extractJsonObject(text: string): string | undefined {
  const start = text.indexOf("{");
  if (start < 0) {
    return undefined;
  }
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}" && --depth === 0) {
      return text.slice(start, i + 1);
    }
  }
  return undefined;
}

const ALLOWED_KINDS = CaseKindSchema.options.join(", ");

/** Zod's issues as one plain sentence. */
function plainIssues(error: z.ZodError): string {
  return error.issues.map((i) => {
    const at = i.path.join(".") || "answer";
    return at === "classification" ? `classification must be one of ${ALLOWED_KINDS}` : `${at}: ${i.message}`;
  }).join("; ");
}

/** The Detective's answer as a Diagnosis: plain JSON, a fenced block, or one object in text; Zod-validated. */
export function parseDiagnosis(raw: string | undefined): Diagnosis {
  const json = extractJsonObject(raw ?? "");
  if (json === undefined) {
    throw new Error("the Detective's answer has no JSON object");
  }
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error("the Detective's answer is not valid JSON");
  }
  const parsed = DiagnosisSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`the Detective's answer is not a valid diagnosis: ${plainIssues(parsed.error)}`);
  }
  return parsed.data;
}

/** The diagnosis, asking the Detective once more (a journaled activity) when its answer is invalid. */
async function diagnose(ctx: CaseContext, raw: string | undefined): Promise<Diagnosis> {
  try {
    return parseDiagnosis(raw);
  } catch (error) {
    const first = error instanceof Error ? error.message : String(error);
    const ask = ctx.askDetective;
    if (ask === undefined) {
      throw error;
    }
    const epoch = await runStageEpoch(ctx, "investigate", [
      { id: "detective-repair", kind: "activity", run: async () => ({ answer: await ask(raw ?? "", first) }) },
    ], { taskSuffix: "repair" });
    const answer = (epoch.results["detective-repair"] as { answer?: string } | undefined)?.answer;
    try {
      return parseDiagnosis(answer);
    } catch (again) {
      throw new Error(`the Detective's answer is still not a valid diagnosis after one repair: ${again instanceof Error ? again.message : String(again)}`, { cause: again });
    }
  }
}

/**
 * Investigate, second half: check the Detective's typed Diagnosis, then run Night Bisect when the commits
 * since the last green one are known (one journaled activity per probe).
 */
export async function investigate(ctx: CaseContext, args: StageArgs): Promise<JsonObject> {
  const diagnosis = await diagnose(ctx, optString(args["diagnosis"]));
  narrate(ctx, "investigate", `Classified as ${diagnosis.classification}`, diagnosis.why,
    { type: "log", ref: "reproduce/test-run-1", ...(diagnosis.evidence[0] === undefined ? {} : { excerpt: diagnosis.evidence[0] }) });
  const kind = await settleKind(ctx, diagnosis, quarantined(args));
  const range = ctx.ports.bisect;
  if (range === undefined || range.commits.length === 0) {
    return output("investigate", "done", `${diagnosis.why} (no green baseline: bisect skipped)`, undefined, { diagnosis: JSON.stringify(diagnosis), culpritSha: "", kind });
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
    kind,
  });
}

/**
 * The effective kind after the Detective. When it differs from the opening kind (a case opened as `unknown`), the
 * change is journaled once, in a journaled activity (replayed, not written again, on resume): a `case.kind_changed`
 * line for the report and a `case.meta` line for the case page.
 */
async function settleKind(ctx: CaseContext, diagnosis: Diagnosis, isQuarantined: boolean): Promise<CaseKind> {
  const opening = ctx.payload.kind;
  const kind = effectiveKind(opening, diagnosis.classification, isQuarantined);
  if (kind === opening) {
    return kind;
  }
  const { caseId } = ctx.payload;
  await runStageEpoch(ctx, "investigate", [{
    id: "kind-change",
    kind: "activity",
    run: () => {
      ctx.log.write({ caseId, agent: "Detective", stage: "investigate", event: KIND_CHANGED_EVENT, detail: kindChange(opening, kind) });
      ctx.log.write({ caseId, agent: "Detective", stage: "investigate", event: CASE_META_EVENT, detail: metaDetail({ kind: opening, classifiedAs: kind }) });
      return { from: opening, to: kind };
    },
  }], { taskSuffix: "kind" });
  return kind;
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
  // Quarantine first: no Detective answer turns a quarantined case into a fixable one.
  const kind = kindOf(ctx, args);
  if (quarantined(args) || isReportOnly(kind) || args["outcome"] === "flaky") {
    return output("change", "skipped", "not needed for this case", undefined, none);
  }
  await requireScreened(ctx, "change", args, "run_tirion");
  const missingProof = await proofBeforeFix(ctx);
  if (missingProof !== undefined) {
    return missingProof;
  }
  const diagnosis = parseDiagnosis(optString(args["diagnosis"]));
  const culprit = ctx.ports.bisect?.commits.find((c) => c.sha === optString(args["culpritSha"]));
  const lessons = await recallFor(ctx, `${diagnosis.why} ${(culprit?.files ?? []).join(" ")}`);
  const task = await fixTask(ctx, args, { kind, diagnosis, culprit, lessons });
  const epoch = await runStageEpoch(ctx, "change", [
    {
      id: "tirion-run",
      kind: "activity",
      run: async () => {
        const result = await ctx.ports.runFixer(task);
        if (result.exit_classification !== "success") {
          throw new Error(tirionFailure(result));
        }
        return { sessionId: result.session_id, exit: result.exit_classification };
      },
    },
    { id: "read-changeset", kind: "activity", run: async () => JSON.parse(JSON.stringify(await ctx.ports.readChangeSet())) as JsonObject },
  ]);
  const changeSet = ChangeSetSchema.parse(epoch.results["read-changeset"]);
  const violations = caseViolations(ctx, changeSet);
  const diffLines = changeSet.files.reduce((n, f) => n + f.added + f.removed, 0);
  await auditDiffRecheck(ctx, violations);
  if (violations.length > 0) {
    const why = `guard refused Tirion's diff: ${violations.map((v) => `${v.rule}${v.path === undefined ? "" : ` (${v.path})`}`).join(", ")}`;
    narrate(ctx, "change", "Fix parked for a person", why, "guard/diff_recheck");
    return output("change", "needs_person", why, epoch, none);
  }
  const why = `Tirion changed ${changeSet.files.length} file(s), ${diffLines} lines, for: ${diagnosis.why}`;
  const first = lessons[0];
  narrate(ctx, "change", `Fix written on ${caseBranch(ctx.payload.caseId)}`, why,
    first === undefined ? "tirion-result.json" : { type: "lesson", ref: `PR #${first.sourcePrs.join(", #")}`, excerpt: first.text });
  return output("change", "done", why, epoch, {
    headSha: changeSet.headSha,
    diffLines,
    learnedFrom: learnedFrom(lessons),
    lessons: JSON.stringify(lessons),
    suspectFiles: JSON.stringify(culprit?.files ?? [sonarIssueOf(args)?.file].filter((f) => f !== undefined)),
  });
}

interface FixInputs {
  readonly kind: CaseKind;
  readonly diagnosis: Diagnosis;
  readonly culprit: { readonly sha: string; readonly message: string; readonly files: readonly string[] } | undefined;
  readonly lessons: readonly Lesson[];
}

/** The Fixer's task: the diagnosis, this attempt's failing output, the culprit, lessons, and a repo_bug's regression test. */
async function fixTask(ctx: CaseContext, args: StageArgs, f: FixInputs): Promise<string> {
  return buildFixTask({
    title: ctx.payload.title, kind: f.kind, why: f.diagnosis.why, evidence: f.diagnosis.evidence,
    failingOutput: (await currentFailingOutput(ctx)) ?? "", ...(f.culprit === undefined ? {} : { culprit: f.culprit }),
    lessons: lessonsForPrompt(f.lessons), sonarIssue: sonarIssueOf(args), regressionTest: caseProof(ctx)?.testPath,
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
