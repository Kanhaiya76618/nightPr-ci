import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type ModelProvider,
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
import { openLessonStore, recallLessons } from "../memory/lessons.js";
import type { CasePayload } from "../schemas/case.js";
import { STAGE_AGENT, type CaseContext, type CasePorts } from "../stages/context.js";
import type { GithubPort } from "../tools/github-port.js";
import { parseDiagnosis } from "../stages/fix-stages.js";
import { FencedNightLog } from "../log/fenced-log.js";
import { DETECTIVE_INSTRUCTIONS, DETECTIVE_TOOLS, REPLAY_DETECTIVE_MODEL, caseWorkflow, detectiveSpec, stageTools } from "./case-workflow.js";
import { GRAPH_CHANGED_EVENT, GRAPH_CHANGED_PARKED, planResume } from "./graph-change.js";
import {
  isFinished, isSavedPhase, loadCheckpoint, resumeMessage, rewindCheckpoint, saveCheckpoint, stageOf, type SavedCheckpoint,
} from "./checkpoint.js";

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
  /** Replay mode: the recording. Live mode passes `ports` and `detective` instead. */
  readonly fixture?: ReplayFixture;
  /** Live mode: the Detective's model provider (replay mode uses the recorded answer). */
  readonly detective?: ModelProvider;
  /** Abort to stop after the current stage (graceful stop); the checkpoint keeps the progress. */
  readonly drain?: AbortSignal;
  /** Where the resume line is printed besides the log (the console). */
  readonly announce?: (line: string) => void;
  /** The outside world; default: the recording's replay ports. */
  readonly ports?: CasePorts;
  readonly policy?: GuardPolicy;
  /** The repo's `sonar.gate` (default: required). */
  readonly sonarGate?: "required" | "advisory";
}

export interface CaseOutcome {
  readonly status: "succeeded" | "failed" | "stopped";
  readonly resumeMessage?: string;
  readonly error?: string;
  /** False when another attempt can't help (the queue dead-letters the case instead of retrying it). */
  readonly retryable?: boolean;
}

/** Run a case's workflow from the start, or resume it from its saved checkpoint. */
export async function runCase(payload: CasePayload, deps: RunCaseDeps): Promise<CaseOutcome> {
  const { workspaceId, caseId } = payload;
  const file = deps.paths.checkpoint(workspaceId, caseId);
  const onDisk = loadCheckpoint(file);
  if (onDisk !== undefined && isFinished(onDisk.checkpoint)) {
    deps.log.write({ caseId, agent: "worker", event: "case.already_finished", idempotentSkip: true, resumed: true });
    return { status: "succeeded" };
  }
  const provider = detectiveProvider(deps);
  const detective = detectiveSpec(provider.id);
  const workflow = caseWorkflow(detective);
  const plan = onDisk === undefined ? undefined : planResume(workflow, onDisk);
  if (plan?.kind === "refused") {
    deps.log.write({ caseId, agent: "worker", event: "case.needs_person", detail: GRAPH_CHANGED_PARKED });
    return { status: "failed", error: GRAPH_CHANGED_PARKED, retryable: false };
  }
  const saved = withoutInvalidAnswer(file, plan?.saved, deps.log, caseId);
  if (plan?.kind === "changed") {
    deps.log.write({ caseId, agent: "worker", event: GRAPH_CHANGED_EVENT, resumed: true, detail: plan.detail });
  }
  const ctx: CaseContext = { ...buildContext(payload, deps, saved), askDetective: askDetective(provider) };
  const message = saved === undefined ? undefined : await announceResume(ctx, saved, deps.announce);
  const runner = new AgentWorkflowRunner({
    runtime: caseRuntime(ctx, provider),
    journal: false, // our journaled epochs inside each stage are the journal (docs/research.md §2, limit 5)
    agents: [detective],
    onEvent: (event) => onWorkflowEvent(ctx, file, event),
  });
  const input = {
    input: { caseId, workspaceId },
    workspaceId,
    ...(deps.drain === undefined ? {} : { drain: deps.drain }),
  };
  const out = saved === undefined
    ? await runner.run(workflow, input)
    : await runner.resume(workflow, input, { checkpoint: saved.checkpoint, ...(plan?.kind === "changed" ? { allowGraphChange: true } : {}) });
  return settle(ctx, out, message, deps.drain);
}

/**
 * A saved Detective answer that failed validation is not reused: the checkpoint goes back to just before
 * Investigate, so the next attempt asks the model again (instead of failing the same way in milliseconds).
 */
function withoutInvalidAnswer(file: string, saved: SavedCheckpoint | undefined, log: NightLog, caseId: string): SavedCheckpoint | undefined {
  const nodes = saved?.checkpoint.state["nodes"];
  const node = typeof nodes === "object" && nodes !== null && !Array.isArray(nodes) ? nodes["investigate"] : undefined;
  if (saved === undefined || typeof node !== "object" || node === null || Array.isArray(node) || saved.checkpoint.completedNodeIds.includes("bisect")) {
    return saved;
  }
  const content = node["content"];
  try {
    parseDiagnosis(typeof content === "string" ? content : JSON.stringify(content));
    return saved;
  } catch (error) {
    const back = rewindCheckpoint(saved, "investigate");
    if (back !== undefined) {
      saveCheckpoint(file, back);
    }
    log.write({
      caseId, agent: "Detective", stage: "investigate", step: "detective", event: "step.retried", resumed: true,
      detail: `the saved answer failed validation (${error instanceof Error ? error.message : String(error)}); asking the Detective again`,
    });
    return back;
  }
}

function textOf(content: string | readonly { readonly type: string; readonly text?: string }[] | undefined): string {
  if (content === undefined || typeof content === "string") {
    return content ?? "";
  }
  return content.map((p) => (p.type === "text" ? p.text ?? "" : "")).join("");
}

/** One repair ask: the Detective's invalid answer and the validation error, with the same output schema. */
function askDetective(provider: ModelProvider): (answer: string, error: string) => Promise<string> {
  return async (answer, error) => {
    const response = await provider.generate({
      agent: detectiveSpec(provider.id),
      messages: [
        { role: "system", content: DETECTIVE_INSTRUCTIONS },
        { role: "user", content: `Your answer was:\n${answer}\n\nIt was refused: ${error}\nReply with one valid JSON object only.` },
      ],
      tools: [],
      modalities: ["text"],
    });
    return textOf(response.content as Parameters<typeof textOf>[0]);
  };
}

/** Replay: Omega's scripted model answering with the recorded diagnosis. Live: the provider passed in. */
function detectiveProvider(deps: RunCaseDeps): ModelProvider {
  if (deps.detective !== undefined) {
    return deps.detective;
  }
  if (deps.fixture === undefined) {
    throw new Error("a case needs a recording or a Detective model");
  }
  return scriptedModel({ id: REPLAY_DETECTIVE_MODEL, turns: [JSON.stringify(deps.fixture.detective)] });
}

function defaultPorts(payload: CasePayload, deps: RunCaseDeps): CasePorts {
  if (deps.ports !== undefined) {
    return deps.ports;
  }
  if (deps.fixture === undefined) {
    throw new Error("a case needs a recording or live ports");
  }
  return {
    ...replayPorts(deps.fixture),
    recallLessons: (query: string) => recallLessons(openLessonStore(deps.paths, payload.workspaceId, payload.repo), query),
  };
}

function buildContext(payload: CasePayload, deps: RunCaseDeps, saved: SavedCheckpoint | undefined): CaseContext {
  const { workspaceId } = payload;
  return {
    ...deps,
    payload,
    ports: defaultPorts(payload, deps),
    audit: openAuditLedger(deps.paths, workspaceId),
    policy: deps.policy ?? DEFAULT_GUARD_POLICY,
    flags: { untrustedText: saved === undefined ? false : savedUntrusted(saved) },
    resumed: saved !== undefined,
  };
}

/** The case's Omega runtime: the stage tools, the Detective's model, and the guard on every model tool call. */
function caseRuntime(ctx: CaseContext, provider: ModelProvider): OmegaRuntime {
  const providers = new ProviderRegistry().register(provider);
  const tools = new ToolRegistry();
  for (const t of stageTools(ctx)) {
    tools.register(t);
  }
  const preActionAuthorizer = createGuardAuthorizer({
    workspaceId: ctx.payload.workspaceId,
    allowedTools: DETECTIVE_TOOLS,
    policy: ctx.policy,
    audit: ctx.audit,
    isUntrusted: () => ctx.flags.untrustedText,
  });
  return new OmegaRuntime({ providers, tools, preActionAuthorizer });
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
    if (ctx.log instanceof FencedNightLog && !ctx.log.mayWrite()) {
      return; // Not this worker's case any more (fencing): its checkpoint is not written.
    }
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

