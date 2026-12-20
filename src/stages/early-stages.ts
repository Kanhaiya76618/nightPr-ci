import type { JsonObject, JsonValue } from "@future-agi/omega-core";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FAILING_OUTPUT_FILE, FAILING_OUTPUT_MAX_CHARS, TEST_RUNS } from "../constants.js";
import { classifyRuns } from "../reproduce/reproducer.js";
import { TestRunSchema } from "../schemas/case.js";
import { CHECK_RUNNERS, SENTINEL_CHECKS, screenResult } from "../sentinel/screen.js";
import type { SentinelFinding } from "../sentinel/types.js";
import { caseId as fingerprint, signatureFor } from "../store/fingerprint.js";
import type { CaseContext } from "./context.js";
import { runStageEpoch, type StageStep } from "./stage-epoch.js";
import { narrate, output, requireScreened, sandboxTakeover, type StageArgs } from "./stage-util.js";

export async function trigger(ctx: CaseContext): Promise<JsonObject> {
  const { workspaceId, repo, kind, caseId } = ctx.payload;
  const steps: StageStep[] = [
    {
      id: "fingerprint",
      kind: "compute",
      run: () => {
        const id = fingerprint(workspaceId, repo, kind, signatureFor(kind, ctx.payload.signature ?? ctx.fixture?.case.signature ?? {}));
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

/**
 * Screen (Sentinel): every check is its own journaled activity, run on data only (the diff, commit metadata,
 * dependency coordinates, PR text). Nothing from the repository runs here. The verdict is the worst finding.
 */
export async function screen(ctx: CaseContext): Promise<JsonObject> {
  const { screenInput, sentinelContext, sentinel } = ctx.ports;
  const steps: StageStep[] = SENTINEL_CHECKS.map((id) => ({
    id: `check-${id}`,
    kind: "activity",
    run: async () => (await CHECK_RUNNERS[id](screenInput, sentinelContext, sentinel)).map(toJson),
  }));
  const epoch = await runStageEpoch(ctx, "screen", steps);
  const findings = Object.values(epoch.results).flatMap((r) => (Array.isArray(r) ? (r as unknown as SentinelFinding[]) : []));
  const result = screenResult(findings);
  ctx.flags.untrustedText = result.untrustedText;
  const notable = findings.filter((f) => f.severity !== "info");
  const why = notable.length === 0 ? "no check fired" : notable.map((f) => `${f.check}: ${f.detail}`).join("; ");
  const first = notable[0];
  narrate(ctx, "screen", `Screen verdict: ${result.verdict}`, result.verdict === "quarantine" ? `quarantined, nothing from it runs: ${why}` : why,
    { type: "log", ref: first === undefined ? "sentinel" : `sentinel/${first.check}`, ...(first?.path === undefined ? {} : { excerpt: first.path }) });
  return output("screen", "done", why, epoch, {
    verdict: result.verdict,
    findings: notable.length,
    untrustedText: result.untrustedText,
  });
}

function toJson(f: SentinelFinding): JsonValue {
  return Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)) as JsonValue;
}

/**
 * The failing test output, kept in the case folder for the case page's log (`GET /cases/:id/output`). Live ports
 * already write it on the first failing run; a recorded case writes its recording's excerpt. Never overwritten.
 */
function saveFailingOutput(ctx: CaseContext, failed: boolean): void {
  const file = path.join(ctx.paths.caseDir(ctx.payload.workspaceId, ctx.payload.caseId), FAILING_OUTPUT_FILE);
  const output = failed ? ctx.ports.failingOutput : "";
  if (output === "" || existsSync(file)) {
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, output.slice(-FAILING_OUTPUT_MAX_CHARS), "utf8");
}

/** Reproduce: build + tests three times in the no-network sandbox; each run a journaled activity. */
export async function reproduce(ctx: CaseContext, args: StageArgs): Promise<JsonObject> {
  await requireScreened(ctx, "reproduce", args, "run_tests");
  const steps: StageStep[] = Array.from({ length: TEST_RUNS }, (_, i) => ({
    id: `test-run-${i + 1}`,
    kind: "activity",
    run: async () => ({ ...(await ctx.ports.runTests(i + 1)) }),
  }));
  const epoch = await runStageEpoch(ctx, "reproduce", steps, { onTakeover: sandboxTakeover(ctx, "reproduce") });
  const runs = steps.map((s) => TestRunSchema.parse(epoch.results[s.id]));
  const c = classifyRuns(runs);
  const failed = runs.filter((r) => r.exitCode !== 0).length;
  const why = c.outcome === "passed"
    ? `could not reproduce: ${runs.length} of ${runs.length} runs passed`
    : `${failed} of ${runs.length} runs failed${c.outcome === "flaky" ? `; flaky: ${c.flakyTests.join(", ")}` : ""}`;
  narrate(ctx, "reproduce", `Reproduce: ${c.outcome}`, why, "reproduce/test-run-1");
  saveFailingOutput(ctx, failed > 0);
  // A PR under review, or a repo hunt on a green branch, goes on to the Hunter when its tests pass; any other passing case is done.
  const hunting = (ctx.payload.kind === "pr_review" || ctx.payload.kind === "repo_hunt") && ctx.ports.hunt !== undefined;
  return output("reproduce", "done", why, epoch, {
    outcome: c.outcome,
    route: c.outcome === "passed" && !hunting ? "deliver" : "investigate",
    failingTests: [...c.failingTests],
    flakyTests: [...c.flakyTests],
    excerpt: ctx.ports.failingOutput,
  });
}
