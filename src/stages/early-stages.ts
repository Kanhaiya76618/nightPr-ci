import type { JsonObject, JsonValue } from "@future-agi/omega-core";
import path from "node:path";
import { FAILING_OUTPUT_FILE, TEST_RUNS } from "../constants.js";
import { readFailingOutput, removeFailingOutput, trimFailingOutput, writeFailingOutput } from "../reproduce/failing-output.js";
import { classifyRuns } from "../reproduce/reproducer.js";
import { healedRun, healStepId, SELF_HEAL_ROUNDS, selfHealRound } from "../reproduce/self-heal.js";
import { TestRunSchema, type TestRun } from "../schemas/case.js";
import { CHECK_RUNNERS, SENTINEL_CHECKS, screenResult } from "../sentinel/screen.js";
import type { SentinelFinding } from "../sentinel/types.js";
import { caseId as fingerprint, signatureFor } from "../store/fingerprint.js";
import { describeSonarIssue, needsFailingTest, SonarIssueLookupSchema } from "../verify/sonar-issue.js";
import type { CaseContext } from "./context.js";
import { latestEpochId, runStageEpoch, type StageEpoch, type StageStep } from "./stage-epoch.js";
import { recordEnding } from "./ending.js";
import { notReproducedWhy, proofBeforeTests, proofDidNotFail } from "./bug-proof.js";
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

/** No test ran: Needs you as an infra_error, with the last output lines as the reason. */
function couldNotRun(ctx: CaseContext, epoch: StageEpoch & { readonly epochId: string }, reason: string, runs: readonly TestRun[]): JsonObject {
  const why = `infra_error: the tests could not run (no test results). Last output:\n${reason}`;
  narrate(ctx, "reproduce", "Reproduce: the tests could not run", why, "reproduce/test-run-1");
  ctx.log.write({ caseId: ctx.payload.caseId, agent: "Reproducer", stage: "reproduce", event: "case.needs_person", detail: why });
  saveFailingOutput(ctx, epoch.epochId, runs);
  return output("reproduce", "needs_person", why, epoch, {
    outcome: "could_not_run", classification: "infra_error", route: "deliver", failingTests: [], flakyTests: [], excerpt: reason,
  });
}

function failingOutputFile(ctx: CaseContext): string {
  return path.join(ctx.paths.caseDir(ctx.payload.workspaceId, ctx.payload.caseId), FAILING_OUTPUT_FILE);
}

/**
 * This attempt's failing output, written fresh to the case folder (the Detective's tool and the case page read it):
 * the first failing run's excerpt (a recorded run without one: the recording's excerpt). A passing attempt removes
 * the file, so no earlier attempt's output stays behind. Returns what was written ("" when nothing failed).
 */
function saveFailingOutput(ctx: CaseContext, attempt: string, runs: readonly TestRun[]): string {
  const file = failingOutputFile(ctx);
  const first = runs.find((r) => r.exitCode !== 0);
  const text = first === undefined ? "" : first.excerpt ?? trimFailingOutput(ctx.ports.failingOutput || (first.reason ?? ""));
  if (first === undefined) {
    removeFailingOutput(file);
  } else {
    writeFailingOutput(file, attempt, text);
  }
  return text;
}

/**
 * The failing output of the current Reproduce attempt; undefined when the file is missing or belongs to another
 * attempt (an older run's text is never handed on).
 */
export async function currentFailingOutput(ctx: CaseContext): Promise<string | undefined> {
  const attempt = await latestEpochId(ctx, "reproduce");
  return attempt === undefined ? undefined : readFailingOutput(failingOutputFile(ctx), attempt);
}

/**
 * Reproduce: after Screen cleared the case, a dependency prefetch (its own container, with network), then build +
 * tests three times offline in the no-network sandbox; each a journaled activity. A run with no test results is
 * "could not run": the case goes to Needs you as an infra_error with the run's last output lines, never to Investigate.
 * When the first run could not run for missing artifacts, up to SELF_HEAL_ROUNDS self-heal steps fetch exactly those
 * and run it again before runs 2 and 3.
 */
export async function reproduce(ctx: CaseContext, args: StageArgs): Promise<JsonObject> {
  await requireScreened(ctx, "reproduce", args, "run_tests");
  if (ctx.payload.kind === "sonar_issue") {
    return readIssue(ctx);
  }
  // A repo_bug runs the tests only with its proof test written into the worktree first.
  const placed = ctx.payload.kind === "repo_bug" ? await proofBeforeTests(ctx) : undefined;
  if (placed !== undefined && "stop" in placed) {
    return placed.stop;
  }
  const proof = placed?.proof;
  const testSteps: StageStep[] = Array.from({ length: TEST_RUNS }, (_, i) => ({
    id: `test-run-${i + 1}`,
    kind: "activity",
    run: async () => ({ ...(await ctx.ports.runTests(i + 1)) }),
  }));
  const epoch = await runStageEpoch(ctx, "reproduce", reproduceSteps(ctx, testSteps), { onTakeover: sandboxTakeover(ctx, "reproduce") });
  const runs = testSteps.map((s, i) => (i === 0 ? healedRun(epoch.results, healRoundsOf(ctx)) : TestRunSchema.parse(epoch.results[s.id])));
  const c = classifyRuns(runs);
  if (c.outcome === "could_not_run") {
    return couldNotRun(ctx, epoch, c.reason ?? "no test results", runs);
  }
  const notFailing = proof === undefined ? undefined : proofDidNotFail(ctx, epoch, proof, runs, c.failingTests);
  if (notFailing !== undefined) {
    return notFailing;
  }
  const failed = runs.filter((r) => r.exitCode !== 0).length;
  const why = c.outcome === "passed"
    ? notReproducedWhy(proof, runs.length)
    : `${failed} of ${runs.length} runs failed${c.outcome === "flaky" ? `; flaky: ${c.flakyTests.join(", ")}` : ""}`;
  narrate(ctx, "reproduce", `Reproduce: ${c.outcome}`, why, "reproduce/test-run-1");
  const excerpt = saveFailingOutput(ctx, epoch.epochId, runs);
  // A PR under review, or a repo hunt on a green branch, goes on to the Hunter when its tests pass; any other passing case is done.
  const hunting = (ctx.payload.kind === "pr_review" || ctx.payload.kind === "repo_hunt") && ctx.ports.hunt !== undefined;
  if (c.outcome === "passed" && !hunting) {
    // Recorded before this stage finishes, so nothing cheers a pass that fixed nothing.
    recordEnding(ctx, "Reproducer", "reproduce", "not_reproduced", why);
  }
  return output("reproduce", "done", why, epoch, {
    outcome: c.outcome,
    route: c.outcome === "passed" && !hunting ? "deliver" : "investigate",
    failingTests: [...c.failingTests],
    flakyTests: [...c.flakyTests],
    excerpt,
  });
}

const NO_SONAR = "no SonarQube project and token for this repo, so its issue can't be read";

/**
 * Reproduce for a `sonar_issue` case: the open issue is the proof, so no test runs here (they pass: the issue is not a
 * failing test). SonarQube is asked whether it is still open, and the dependencies are fetched for Verify's offline
 * runs. What SonarQube calls a BUG is a real bug: proof-first, so it is left to the bug hunt, never fixed unproved.
 */
async function readIssue(ctx: CaseContext): Promise<JsonObject> {
  const { sonarIssue, prefetch } = ctx.ports;
  const none = { route: "deliver", failingTests: [], flakyTests: [], excerpt: "", sonarIssue: "" };
  if (sonarIssue === undefined) {
    narrate(ctx, "reproduce", "Reproduce: the SonarQube issue can't be read", NO_SONAR, "reproduce/sonar-issue");
    ctx.log.write({ caseId: ctx.payload.caseId, agent: "Reproducer", stage: "reproduce", event: "case.needs_person", detail: NO_SONAR });
    return output("reproduce", "needs_person", NO_SONAR, undefined, { ...none, outcome: "sonar_unavailable" });
  }
  const fixable = (value: JsonValue | undefined): boolean => {
    const read = SonarIssueLookupSchema.parse(value);
    return read.status === "open" && !needsFailingTest(read.issue);
  };
  const epoch = await runStageEpoch(ctx, "reproduce", [
    { id: "sonar-issue", kind: "activity", run: async () => ({ ...(await sonarIssue()) }) as JsonObject },
    ...(prefetch === undefined ? [] : [{
      id: "prefetch", kind: "activity" as const,
      run: async ({ prior }: { readonly prior: Readonly<Record<string, JsonValue>> }) => (fixable(prior["sonar-issue"]) ? { ...(await prefetch()) } : { status: "skipped" }),
    }]),
  ]);
  const lookup = SonarIssueLookupSchema.parse(epoch.results["sonar-issue"]);
  const file = failingOutputFile(ctx);
  if (lookup.status === "closed" || needsFailingTest(lookup.issue)) {
    removeFailingOutput(file);
    const outcome = lookup.status === "closed" ? "sonar_closed" : "needs_proof";
    const why = lookup.status === "closed" ? `nothing to fix: ${lookup.reason}` : "SonarQube calls it a bug, and a bug needs a failing test before it is fixed";
    narrate(ctx, "reproduce", `Reproduce: ${lookup.status === "closed" ? "the SonarQube issue is closed" : "no proof yet"}`, why, "reproduce/sonar-issue");
    recordEnding(ctx, "Reproducer", "reproduce", lookup.status === "closed" ? "nothing_to_fix" : "needs_proof", why);
    return output("reproduce", "done", why, epoch, { ...none, outcome });
  }
  const excerpt = describeSonarIssue(lookup.issue);
  writeFailingOutput(file, epoch.epochId, excerpt);
  const why = `the open issue is the proof: ${lookup.issue.rule} in ${lookup.issue.file}`;
  narrate(ctx, "reproduce", "Reproduce: the SonarQube issue is open", why, "reproduce/sonar-issue");
  return output("reproduce", "done", why, epoch, {
    ...none, outcome: "sonar_open", route: "investigate", excerpt, sonarIssue: JSON.stringify(lookup.issue),
  });
}

/** How many self-heal rounds these ports allow. */
export function healRoundsOf(ctx: CaseContext): number {
  return ctx.ports.fetchArtifacts === undefined ? 0 : SELF_HEAL_ROUNDS;
}

/** The self-heal steps after `test-run-1` (none when the ports can't fetch artifacts). */
export function healSteps(ctx: CaseContext, runTests: () => Promise<TestRun>): StageStep[] {
  const fetchArtifacts = ctx.ports.fetchArtifacts;
  return fetchArtifacts === undefined ? [] : Array.from({ length: SELF_HEAL_ROUNDS }, (_, i): StageStep => ({
    id: healStepId(i + 1),
    kind: "activity",
    run: async ({ prior }) => ({ ...(await selfHealRound(i + 1, healedRun(prior, i), { fetchArtifacts, runTests })) }),
  }));
}

/** prefetch (when the ports have one), test-run-1, self-heal-1..N (when they can fetch artifacts), test-run-2..3. */
function reproduceSteps(ctx: CaseContext, testSteps: readonly StageStep[]): StageStep[] {
  const { prefetch } = ctx.ports;
  const prefetchStep: StageStep[] = prefetch === undefined ? [] : [{ id: "prefetch", kind: "activity", run: async () => ({ ...(await prefetch()) }) }];
  const [first, ...rest] = testSteps;
  return [...prefetchStep, ...(first === undefined ? [] : [first]), ...healSteps(ctx, () => ctx.ports.runTests(1)), ...rest];
}
