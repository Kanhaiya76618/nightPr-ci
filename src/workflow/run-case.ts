import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type OmegaDurableTaskJournalStore,
} from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";
import type { NightLog } from "../log/night-log.js";
import type { Paths } from "../paths.js";
import type { ReplayFixture } from "../replay/fixture.js";
import { STAGES, type CasePayload, type StageName } from "../schemas/case.js";
import { STAGE_AGENT, type CaseContext } from "../stages/context.js";
import type { GithubPort } from "../tools/github-port.js";
import { REPLAY_DETECTIVE_MODEL, caseWorkflow, detectiveSpec, stageTools } from "./case-workflow.js";
import { isFinished, isSavedPhase, loadCheckpoint, resumeMessage, saveCheckpoint, type SavedCheckpoint } from "./checkpoint.js";

export interface RunCaseDeps {
  readonly paths: Paths;
  readonly journal: OmegaDurableTaskJournalStore;
  readonly github: GithubPort;
  readonly log: NightLog;
  readonly fixture: ReplayFixture;
  /** Abort to stop after the current stage (graceful stop); the checkpoint keeps the progress. */
  readonly drain?: AbortSignal;
  /** Where the resume line is printed besides the log (the console). */
  readonly announce?: (line: string) => void;
}

export interface CaseOutcome {
  readonly status: "succeeded" | "failed" | "stopped";
  readonly resumeMessage?: string;
  readonly error?: string;
}

/** Run a case's workflow from the start, or resume it from its saved checkpoint. */
export async function runCase(payload: CasePayload, deps: RunCaseDeps): Promise<CaseOutcome> {
  const { workspaceId, caseId } = payload;
  const file = deps.paths.checkpoint(workspaceId, caseId);
  const saved = loadCheckpoint(file);
  if (saved !== undefined && isFinished(saved.checkpoint)) {
    deps.log.write({ caseId, agent: "worker", event: "case.already_finished", idempotentSkip: true, resumed: true });
    return { status: "succeeded" };
  }
  const ctx: CaseContext = { ...deps, payload, resumed: saved !== undefined };
  const message = saved === undefined ? undefined : await announceResume(ctx, saved, deps.announce);

  // Replay mode: the Detective's model is Omega's scripted model answering with the recorded diagnosis.
  const providers = new ProviderRegistry().register(
    scriptedModel({ id: REPLAY_DETECTIVE_MODEL, turns: [JSON.stringify(deps.fixture.detective)] }),
  );
  const tools = new ToolRegistry();
  for (const t of stageTools(ctx)) {
    tools.register(t);
  }
  const detective = detectiveSpec(REPLAY_DETECTIVE_MODEL);
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ providers, tools }),
    journal: false, // our journaled epochs inside each stage are the journal (docs/research.md §2, limit 5)
    agents: [detective],
    onEvent: (event) => onWorkflowEvent(ctx, file, event),
  });
  const workflow = caseWorkflow(detective);
  const input = {
    input: { caseId, workspaceId },
    workspaceId,
    ...(deps.drain === undefined ? {} : { drain: deps.drain }),
  };
  const out = saved === undefined
    ? await runner.run(workflow, input)
    : await runner.resume(workflow, input, { checkpoint: saved.checkpoint });
  return settle(ctx, out, message, deps.drain);
}

async function announceResume(ctx: CaseContext, saved: SavedCheckpoint, announce?: (line: string) => void): Promise<string> {
  const { workspaceId, caseId } = ctx.payload;
  const prefix = `${workspaceId}/${caseId}/`;
  const finished = await ctx.journal.list({ status: "succeeded" });
  const steps = finished.filter((r) => r.taskId.startsWith(prefix)).length;
  const message = resumeMessage(caseId, saved.checkpoint, steps);
  ctx.log.write({ caseId, agent: "worker", event: "case.resumed", detail: message, resumed: true });
  announce?.(message);
  return message;
}

function settle(ctx: CaseContext, out: AgentWorkflowRunOutput, message: string | undefined, drain?: AbortSignal): CaseOutcome {
  const caseId = ctx.payload.caseId;
  const base = message === undefined ? {} : { resumeMessage: message };
  if (out.status === "succeeded") {
    ctx.log.write({ caseId, agent: "worker", event: "case.completed", resumed: ctx.resumed, detail: "all seven stages finished" });
    return { ...base, status: "succeeded" };
  }
  if (drain?.aborted === true) {
    ctx.log.write({ caseId, agent: "worker", event: "case.stopped", detail: "stopped after the current stage; checkpoint kept" });
    return { ...base, status: "stopped" };
  }
  const failed = out.steps.find((s) => s.status === "failed");
  const error = failed?.error ?? out.statusReason ?? `workflow ${out.status}`;
  ctx.log.write({ caseId, agent: "worker", event: "case.failed", detail: error });
  return { ...base, status: "failed", error };
}

function isStage(id: string | undefined): id is StageName {
  return id !== undefined && (STAGES as readonly string[]).includes(id);
}

function onWorkflowEvent(ctx: CaseContext, file: string, event: AgentWorkflowStreamEvent): void {
  const { workspaceId, caseId } = ctx.payload;
  if (event.kind === "workflow.checkpointed" && event.checkpoint !== undefined && isSavedPhase(event.checkpoint)) {
    saveCheckpoint(file, { workspaceId, caseId, workflowRunId: event.workflowRunId, checkpoint: event.checkpoint });
    return;
  }
  const stage = event.nodeId;
  if (!isStage(stage)) {
    return;
  }
  const agent = STAGE_AGENT[stage];
  if (event.kind === "workflow.step.started") {
    ctx.log.write({ caseId, agent, stage, event: "stage.started", resumed: ctx.resumed });
  } else if (event.kind === "workflow.step.finished") {
    ctx.log.write({ caseId, agent, stage, event: "stage.finished", resumed: ctx.resumed, detail: stageStatus(event) });
    if (stage === "investigate") {
      narrateDiagnosis(ctx);
    }
  } else if (event.kind === "workflow.step.failed") {
    ctx.log.write({ caseId, agent, stage, event: "stage.failed", detail: event.error ?? "" });
  }
}

function stageStatus(event: AgentWorkflowStreamEvent): string {
  const content = event.step?.toolResult?.content ?? event.step?.output;
  if (typeof content === "object" && content !== null && !Array.isArray(content) && "status" in content) {
    return String(content["status"]);
  }
  return "done";
}

function narrateDiagnosis(ctx: CaseContext): void {
  const d = ctx.fixture.detective;
  ctx.log.narrate({
    caseId: ctx.payload.caseId,
    agent: "Detective",
    stage: "investigate",
    what: `Classified as ${d.classification}`,
    why: d.why,
    source: { type: "log", ref: "reproduce/test-run-1", ...(d.evidence[0] === undefined ? {} : { excerpt: d.evidence[0] }) },
  });
}
