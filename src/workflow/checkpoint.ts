import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import path from "node:path";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { STAGES, type StageName } from "../schemas/case.js";

export interface SavedCheckpoint {
  readonly workspaceId: string;
  readonly caseId: string;
  readonly workflowRunId: string;
  readonly checkpoint: AgentWorkflowCheckpoint;
  /** Set only on the checkpoint restart-from wrote: a person asked to go on from here, also under a changed graph. */
  readonly restart?: { readonly fromStage: StageName };
}

/**
 * Write-through checkpoint saver: write a temp file, fsync it, then rename it over the old one. A kill in the
 * middle leaves the previous checkpoint whole. A saver that throws fails the run, which is what we want.
 */
export function saveCheckpoint(file: string, saved: SavedCheckpoint): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, JSON.stringify(saved));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

export function loadCheckpoint(file: string): SavedCheckpoint | undefined {
  if (!existsSync(file)) {
    return undefined;
  }
  const saved = JSON.parse(readFileSync(file, "utf8")) as SavedCheckpoint;
  if (typeof saved.checkpoint !== "object" || !Array.isArray(saved.checkpoint.nextNodeIds)) {
    throw new Error(`checkpoint ${file} is not a workflow checkpoint`);
  }
  return saved;
}

/** Only these phases are resumable; `failed` checkpoints have no next step and are never saved. */
export function isSavedPhase(checkpoint: AgentWorkflowCheckpoint): boolean {
  return checkpoint.phase === "after_superstep" || checkpoint.phase === "finished";
}

export function isFinished(checkpoint: AgentWorkflowCheckpoint): boolean {
  return checkpoint.phase === "finished" || checkpoint.nextNodeIds.length === 0;
}

/** The stage a workflow node belongs to: the `bisect` node is part of Investigate. */
export function stageOf(id: string | undefined): StageName | undefined {
  if (id === "bisect") {
    return "investigate";
  }
  return id !== undefined && (STAGES as readonly string[]).includes(id) ? (id as StageName) : undefined;
}

/** A workflow node's position in the stage order (`input` comes first); undefined for a node that is no stage. */
export function stageIndex(id: string): number | undefined {
  if (id === "input") {
    return -1;
  }
  const stage = stageOf(id);
  return stage === undefined ? undefined : STAGES.indexOf(stage);
}

/**
 * Did the case get as far as `stage`? True too when a later stage was reached and only an older graph lacked this one;
 * false when the case was routed past it straight to Deliver (quarantined, or not reproduced).
 */
function reached(c: AgentWorkflowCheckpoint, stage: StageName): boolean {
  const at = STAGES.indexOf(stage);
  const ids = [...c.completedNodeIds, ...c.nextNodeIds];
  const routedPast = c.matchedEdgeIds.some((e) => {
    const [source = "", target = ""] = e.split("-");
    return target === "deliver" && (stageIndex(source) ?? at) < at;
  });
  return ids.includes(stage) || (!routedPast && ids.some((id) => (stageIndex(id) ?? -1) > at));
}

/**
 * The checkpoint as it stood just before `stage` ran (`restart-from`): the stages before it stay finished with their
 * outputs, `stage` runs next, and every later stage runs again. Undefined for Trigger: the case starts over. Throws
 * when the case never reached `stage` (its inputs would be missing).
 */
export function rewindCheckpoint(saved: SavedCheckpoint, stage: StageName): SavedCheckpoint | undefined {
  const at = STAGES.indexOf(stage);
  if (at === 0) {
    return undefined;
  }
  const c = saved.checkpoint;
  if (!reached(c, stage)) {
    throw new Error(`the case never reached ${stage.charAt(0).toUpperCase()}${stage.slice(1)}, so it can't restart there`);
  }
  const keep = (id: string): boolean => {
    const i = stageIndex(id);
    return i !== undefined && i < at;
  };
  const nodes = c.state["nodes"];
  const steps = c.state["steps"];
  const keptSteps = Array.isArray(steps) ? steps.filter((s) => typeof s === "object" && s !== null && !Array.isArray(s) && keep(String(s["nodeId"]))) : [];
  const supersteps = keptSteps.map((s) => Number((s as Record<string, unknown>)["superstep"] ?? 0));
  const edgeKept = (e: string): boolean => {
    const [source = "", target = ""] = e.split("-");
    return keep(source) && (keep(target) || target === stage);
  };
  return {
    ...saved,
    checkpoint: {
      ...c,
      phase: "after_superstep",
      superstep: Math.max(0, ...supersteps),
      completedNodeIds: c.completedNodeIds.filter(keep),
      scheduledNodeIds: c.scheduledNodeIds.filter(keep),
      matchedEdgeIds: c.matchedEdgeIds.filter(edgeKept),
      nextNodeIds: [stage],
      state: {
        ...c.state,
        ...(typeof nodes === "object" && nodes !== null && !Array.isArray(nodes) ? { nodes: Object.fromEntries(Object.entries(nodes).filter(([id]) => keep(id))) } : {}),
        ...(Array.isArray(steps) ? { steps: keptSteps } : {}),
      },
    },
  };
}

/** `Resumed case 3f9a2c1d at Verify (stage 6 of 7). Skipped 5 finished stages and 5 finished steps.` */
export function resumeMessage(caseId: string, checkpoint: AgentWorkflowCheckpoint, finishedSteps: number): string {
  const next = checkpoint.nextNodeIds.map(stageOf).find((s) => s !== undefined) ?? "deliver";
  const done = new Set(checkpoint.completedNodeIds.map(stageOf).filter((s): s is StageName => s !== undefined && s !== next));
  const finishedStages = done.size;
  const name = `${next.charAt(0).toUpperCase()}${next.slice(1)}`;
  return (
    `Resumed case ${caseId} at ${name} (stage ${STAGES.indexOf(next) + 1} of ${STAGES.length}). ` +
    `Skipped ${plural(finishedStages, "finished stage")} and ${plural(finishedSteps, "finished step")}.`
  );
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}
