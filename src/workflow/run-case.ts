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
import { openAuditLedger } from "../guard/audit.js";
import { createGuardAuthorizer } from "../guard/authorizer.js";
import { DEFAULT_FORBIDDEN_PATHS, DEFAULT_MAX_DIFF_LINES, type GuardPolicy } from "../guard/rules.js";
import type { NightLog } from "../log/night-log.js";
import type { Paths } from "../paths.js";
import type { ReplayFixture } from "../replay/fixture.js";
import { replayPorts } from "../replay/ports.js";
import type { CasePayload } from "../schemas/case.js";
import { STAGE_AGENT, type CaseContext, type CasePorts } from "../stages/context.js";
import type { GithubPort } from "../tools/github-port.js";
import { DETECTIVE_TOOLS, REPLAY_DETECTIVE_MODEL, caseWorkflow, detectiveSpec, stageTools } from "./case-workflow.js";
import { isFinished, isSavedPhase, loadCheckpoint, resumeMessage, saveCheckpoint, stageOf, type SavedCheckpoint } from "./checkpoint.js";

/** Guard policy when a repo sets none (SPEC §8 defaults; Maven test layout). */
export const DEFAULT_GUARD_POLICY: GuardPolicy = {
  maxDiffLines: DEFAULT_MAX_DIFF_LINES,
  forbiddenPaths: DEFAULT_FORBIDDEN_PATHS,
  testPaths: ["src/test/**"],
};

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
  /** The outside world; default: the recording's replay ports. */
  readonly ports?: CasePorts;
  readonly policy?: GuardPolicy;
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
  const ctx: CaseContext = {
    ...deps,
    payload,
    ports: deps.ports ?? replayPorts(deps.fixture),
    audit: openAuditLedger(deps.paths, workspaceId),
    policy: deps.policy ?? DEFAULT_GUARD_POLICY,
    flags: { untrustedText: saved === undefined ? false : savedUntrusted(saved) },
    resumed: saved !== undefined,
  };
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
  // Every tool call a model makes passes the guard: default deny, our rules, the workspace's audit ledger.
  const preActionAuthorizer = createGuardAuthorizer({
    workspaceId,
    allowedTools: DETECTIVE_TOOLS,
    policy: ctx.policy,
    audit: ctx.audit,
    isUntrusted: () => ctx.flags.untrustedText,
  });
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ providers, tools, preActionAuthorizer }),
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

/** Screen's prompt-injection flag from a saved checkpoint, so a resumed case keeps its write tools off. */
function savedUntrusted(saved: SavedCheckpoint): boolean {
  const nodes = saved.checkpoint.state["nodes"];
  const screenNode = typeof nodes === "object" && nodes !== null && !Array.isArray(nodes) ? nodes["screen"] : undefined;
  return JSON.stringify(screenNode ?? null).includes('"untrustedText":true');
}

function onWorkflowEvent(ctx: CaseContext, file: string, event: AgentWorkflowStreamEvent): void {
  const { workspaceId, caseId } = ctx.payload;
  if (event.kind === "workflow.checkpointed" && event.checkpoint !== undefined && isSavedPhase(event.checkpoint)) {
    saveCheckpoint(file, { workspaceId, caseId, workflowRunId: event.workflowRunId, checkpoint: event.checkpoint });
    return;
  }
  const stage = stageOf(event.nodeId);
  if (stage === undefined) {
    return;
  }
  const agent = STAGE_AGENT[stage];
  // A stage starts and finishes once; the bisect node is a later part of Investigate.
  const isStageNode = event.nodeId === stage;
  if (event.kind === "workflow.step.started" && isStageNode) {
    ctx.log.write({ caseId, agent, stage, event: "stage.started", resumed: ctx.resumed });
  } else if (event.kind === "workflow.step.finished" && isStageNode) {
    ctx.log.write({ caseId, agent, stage, event: "stage.finished", resumed: ctx.resumed, detail: stageStatus(event) });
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

