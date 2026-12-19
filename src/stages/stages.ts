import type { JsonObject, JsonValue } from "@future-agi/omega-core";
import { DiagnosisSchema, type CaseKind, type StageName, type StageStatus } from "../schemas/case.js";
import { caseId as fingerprint, signatureFor } from "../store/fingerprint.js";
import { caseBranch, marker } from "../tools/github-port.js";
import { STAGE_AGENT, type CaseContext } from "./context.js";
import { runStageEpoch, type StageEpoch, type StageStep } from "./stage-epoch.js";

/**
 * M1 stub stages. Their shape is final (journaled sub-steps, check-before-act, narration); what they do is
 * read from the recorded case in `replays/` instead of Docker, Tirion and GitHub, which arrive in M2 and M3.
 */

/** Diff cap from SPEC §8. */
export const MAX_DIFF_LINES = 200;
/** Branch every draft PR targets. */
export const INTEGRATION_BRANCH = "night-integration";
/** Label the Courier adds to its PRs. */
export const CREW_LABEL = "nightcrawler";

/** Case kinds that never get a code change (docs/architecture.md §5). */
const REPORT_ONLY: ReadonlySet<CaseKind> = new Set(["flaky_test", "infra_error", "pr_review", "security_alert", "unknown"]);

export type StageArgs = Readonly<Record<string, JsonValue>>;

function output(stage: StageName, status: StageStatus, why: string, epoch: StageEpoch | undefined, extra: JsonObject): JsonObject {
  return { stage, status, why, steps: epoch?.steps ?? 0, replayedSteps: epoch?.replayed ?? 0, ...extra };
}

function narrate(ctx: CaseContext, stage: StageName, what: string, why: string, ref: string): void {
  ctx.log.narrate({
    caseId: ctx.payload.caseId,
    agent: STAGE_AGENT[stage],
    stage,
    what,
    why,
    source: { type: "log", ref },
  });
}

/** Template values arrive as their JSON type, or as "" when the referenced field was null. */
function optString(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optNumber(value: JsonValue | undefined): number | undefined {
  const n = typeof value === "string" && value.length > 0 ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

function quarantined(args: StageArgs): boolean {
  return args["verdict"] === "quarantine";
}

export async function trigger(ctx: CaseContext): Promise<JsonObject> {
  const { workspaceId, repo, kind, caseId } = ctx.payload;
  const steps: StageStep[] = [
    {
      id: "fingerprint",
      kind: "compute",
      run: () => {
        const id = fingerprint(workspaceId, repo, kind, signatureFor(kind, ctx.fixture.case.signature));
        if (id !== caseId) {
          throw new Error(`case id ${caseId} does not match its fingerprint ${id}`);
        }
        return { caseId: id };
      },
    },
    { id: "budget-check", kind: "compute", run: () => ({ withinBudget: true }) },
  ];
  const epoch = await runStageEpoch(ctx, "trigger", steps);
  narrate(ctx, "trigger", `Opened case ${caseId}: ${ctx.payload.title}`, "its fingerprint names it, so it runs once", "fingerprint");
  return output("trigger", "done", "fingerprint computed, budget checked", epoch, {});
}

export async function screen(ctx: CaseContext): Promise<JsonObject> {
  const recorded = ctx.fixture.case.screen;
  const epoch = await runStageEpoch(ctx, "screen", [
    { id: "sentinel-checks", kind: "activity", run: () => ({ verdict: recorded.verdict, findings: recorded.findings.length }) },
  ]);
  const why = recorded.verdict === "quarantine" ? "a check quarantined it: nothing from it runs" : "no check fired";
  narrate(ctx, "screen", `Screen verdict: ${recorded.verdict}`, why, "sentinel-checks");
  return output("screen", "done", why, epoch, { verdict: recorded.verdict });
}

export async function reproduce(ctx: CaseContext, args: StageArgs): Promise<JsonObject> {
  if (quarantined(args)) {
    return output("reproduce", "skipped", "quarantined: nothing runs", undefined, { excerpt: "" });
  }
  const runs = ctx.fixture.case.reproduce.runs;
  const steps: StageStep[] = runs.map((run, i) => ({ id: `test-run-${i + 1}`, kind: "activity", run: () => ({ ...run }) }));
  const epoch = await runStageEpoch(ctx, "reproduce", steps);
  const failing = runs.filter((r) => r.exitCode !== 0).length;
  const why = `${failing} of ${runs.length} runs failed`;
  narrate(ctx, "reproduce", `Reproduced: ${why}`, "a failure is real only if it shows up in the sandbox", "test-run-1");
  return output("reproduce", "done", why, epoch, { excerpt: ctx.fixture.case.reproduce.excerpt, failingRuns: failing });
}

export async function change(ctx: CaseContext, args: StageArgs): Promise<JsonObject> {
  const none = { headSha: "", diffLines: 0 };
  if (quarantined(args) || REPORT_ONLY.has(ctx.payload.kind)) {
    return output("change", "skipped", "not needed for this case", undefined, none);
  }
  const diagnosis = DiagnosisSchema.parse(JSON.parse(optString(args["diagnosis"]) ?? "{}"));
  const fx = ctx.fixture;
  const epoch = await runStageEpoch(ctx, "change", [
    {
      id: "tirion-run",
      kind: "activity",
      run: () => {
        if (fx.tirion.exit_classification !== "success") {
          throw new Error(`Tirion ended with ${fx.tirion.exit_classification}`);
        }
        return { sessionId: fx.tirion.session_id, exit: fx.tirion.exit_classification };
      },
    },
    { id: "read-changeset", kind: "activity", run: () => ({ ...fx.changeSet, files: fx.changeSet.files.map((f) => ({ ...f })) }) },
  ]);
  const diffLines = fx.changeSet.files.reduce((n, f) => n + f.added + f.removed, 0);
  const why = `Tirion changed ${fx.changeSet.files.length} file(s), ${diffLines} lines, for: ${diagnosis.why}`;
  narrate(ctx, "change", `Fix written on ${caseBranch(ctx.payload.caseId)}`, why, "tirion-result.json");
  return output("change", "done", why, epoch, { headSha: fx.changeSet.headSha, diffLines });
}

export async function verify(ctx: CaseContext, args: StageArgs): Promise<JsonObject> {
  const headSha = optString(args["headSha"]);
  if (quarantined(args) || headSha === undefined) {
    return output("verify", "skipped", "no change to verify", undefined, { prNumber: 0 });
  }
  const diffLines = optNumber(args["diffLines"]) ?? 0;
  const runs: StageStep[] = ctx.fixture.case.verify.runs.map((run, i) => ({
    id: `test-run-${i + 1}`,
    kind: "activity",
    run: () => {
      if (run.exitCode !== 0) {
        throw new Error(`tests failed on the fix (run ${i + 1})`);
      }
      return { ...run };
    },
  }));
  const epoch = await runStageEpoch(ctx, "verify", [
    {
      id: "guard-recheck",
      kind: "compute",
      run: () => {
        if (diffLines > MAX_DIFF_LINES) {
          throw new Error(`diff has ${diffLines} lines; the cap is ${MAX_DIFF_LINES}`);
        }
        return { diffLines };
      },
    },
    ...runs,
    ...publishSteps(ctx, headSha),
  ]);
  const pr = epoch.results["open-draft-pr"];
  const prNumber = typeof pr === "object" && pr !== null && !Array.isArray(pr) ? optNumber(pr["prNumber"]) ?? 0 : 0;
  narrate(ctx, "verify", `Draft PR #${prNumber} open to ${INTEGRATION_BRANCH}`, "guard and tests x3 passed first", "open-draft-pr");
  return output("verify", "done", "guard and tests x3 passed; draft PR open", epoch, { prNumber });
}

/** Push, then open the draft PR: each an activity with its own check-before-act read. */
function publishSteps(ctx: CaseContext, headSha: string): StageStep[] {
  const branch = caseBranch(ctx.payload.caseId);
  const gh = ctx.github;
  return [
    {
      id: "push",
      kind: "activity",
      run: async (): Promise<JsonObject> => {
        if ((await gh.remoteBranchSha(branch)) === headSha) {
          return { branch, sha: headSha, idempotentSkip: true };
        }
        await gh.push(branch, headSha);
        return { branch, sha: headSha };
      },
    },
    {
      id: "open-draft-pr",
      kind: "activity",
      run: async (): Promise<JsonObject> => {
        const existing = await gh.findOpenPrByHead(branch);
        if (existing !== undefined) {
          return { prNumber: existing, idempotentSkip: true };
        }
        const body = marker(ctx.payload.caseId, "pr");
        const prNumber = await gh.openDraftPR({ head: branch, base: INTEGRATION_BRANCH, title: ctx.payload.title, body });
        return { prNumber };
      },
    },
  ];
}

export async function deliver(ctx: CaseContext, args: StageArgs): Promise<JsonObject> {
  const prNumber = optNumber(args["prNumber"]) ?? 0;
  const gh = ctx.github;
  const note = marker(ctx.payload.caseId, "report");
  const steps: StageStep[] = prNumber > 0
    ? [
        {
          id: "comment",
          kind: "activity",
          run: async (): Promise<JsonObject> => {
            if (await gh.hasComment(prNumber, note)) {
              return { idempotentSkip: true };
            }
            await gh.comment(prNumber, `${note}\nNightCrawler: tests x3 passed on this fix (replay run).`);
            return { commented: prNumber };
          },
        },
        {
          id: "add-label",
          kind: "activity",
          run: async (): Promise<JsonObject> => {
            if (await gh.hasLabel(prNumber, CREW_LABEL)) {
              return { idempotentSkip: true };
            }
            await gh.addLabel(prNumber, CREW_LABEL);
            return { labelled: prNumber };
          },
        },
      ]
    : [];
  const epoch = await runStageEpoch(ctx, "deliver", [...steps, { id: "report-entry", kind: "compute", run: () => ({ prNumber }) }]);
  const why = prNumber > 0 ? `PR #${prNumber} commented and labelled` : "report-only case";
  narrate(ctx, "deliver", "Case written to the morning report", why, "report-entry");
  return output("deliver", "done", why, epoch, { prNumber });
}
