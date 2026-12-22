import { workflowGraphFingerprint, type AgentWorkflow, type AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { STAGES, type StageName } from "../schemas/case.js";
import { stageIndex, stageOf, type SavedCheckpoint } from "./checkpoint.js";

/**
 * Resuming a case whose checkpoint was written under another workflow graph (the crew's code was
 * updated). Omega refuses that. Only a restart a person asked for may go on under the new graph: restart-from
 * marks the checkpoint it writes, and the first checkpoint of the new run no longer has the mark. So an automatic
 * resume after a crash is refused, also for a case that was restarted earlier.
 */
export const GRAPH_CHANGED_EVENT = "case.graph_changed";
export const GRAPH_RESUMED = "resumed under a changed workflow graph (restart-from)";
export const GRAPH_CHANGED_PARKED = "the crew was updated; run restart-from to continue this case";

export type ResumePlan =
  | { readonly kind: "unchanged"; readonly saved: SavedCheckpoint }
  | { readonly kind: "refused" }
  /** `detail` is the journal line. */
  | { readonly kind: "changed"; readonly saved: SavedCheckpoint; readonly detail: string };

const title = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;

export function planResume(workflow: AgentWorkflow, saved: SavedCheckpoint): ResumePlan {
  const current = workflowGraphFingerprint(workflow);
  if (saved.checkpoint.graphFingerprint !== undefined && saved.checkpoint.graphFingerprint === current) {
    return { kind: "unchanged", saved };
  }
  if (saved.restart === undefined) {
    return { kind: "refused" };
  }
  // Omega wants a fingerprint even when a changed graph is allowed; a checkpoint from before fingerprints is rebuilt.
  if (saved.checkpoint.graphFingerprint !== undefined && mapsOnto(workflow, saved.checkpoint)) {
    return { kind: "changed", saved, detail: GRAPH_RESUMED };
  }
  const stage = saved.restart.fromStage;
  const checkpoint = freshFrom(workflow, saved.checkpoint, stage, current);
  const reused = [...new Set(checkpoint.completedNodeIds.map(stageOf).filter((s): s is StageName => s !== undefined))];
  const outputs = reused.length === 0 ? "" : `, reusing the outputs of ${reused.map(title).join(", ")}`;
  return { kind: "changed", saved: { ...saved, checkpoint }, detail: `${GRAPH_RESUMED}: started fresh from ${title(stage)}${outputs}` };
}

/** Every node and edge the checkpoint names is in the graph, and an edge leads into the next node. */
function mapsOnto(workflow: AgentWorkflow, c: AgentWorkflowCheckpoint): boolean {
  const nodes = new Set(workflow.nodes.map((n) => n.id));
  const edges = new Map(workflow.edges.map((e) => [e.id, e]));
  return [...c.completedNodeIds, ...c.scheduledNodeIds, ...c.nextNodeIds].every((id) => nodes.has(id))
    && c.matchedEdgeIds.every((id) => edges.has(id))
    && c.nextNodeIds.every((next) => c.matchedEdgeIds.some((id) => edges.get(id)?.target === next));
}

/** A checkpoint of the new graph that runs `stage` next: its nodes before `stage` that have a saved output are finished. */
function freshFrom(workflow: AgentWorkflow, old: AgentWorkflowCheckpoint, stage: StageName, fingerprint: string | undefined): AgentWorkflowCheckpoint {
  const at = STAGES.indexOf(stage);
  const outputs = old.state["nodes"];
  const saved = typeof outputs === "object" && outputs !== null && !Array.isArray(outputs) ? outputs : {};
  const done = workflow.nodes.map((n) => n.id).filter((id) => (stageIndex(id) ?? at) < at && Object.hasOwn(saved, id));
  const finished = new Set(done);
  const last = done.at(-1);
  const steps = old.state["steps"];
  return {
    ...old,
    completedNodeIds: done,
    scheduledNodeIds: done,
    matchedEdgeIds: workflow.edges
      .filter((e) => finished.has(e.source) && (finished.has(e.target) || (e.source === last && e.target === stage)))
      .map((e) => e.id),
    nextNodeIds: [stage],
    state: {
      ...old.state,
      nodes: Object.fromEntries(Object.entries(saved).filter(([id]) => finished.has(id))),
      ...(Array.isArray(steps)
        ? { steps: steps.filter((s) => typeof s === "object" && s !== null && !Array.isArray(s) && finished.has(String(s["nodeId"]))) }
        : {}),
    },
    ...(fingerprint === undefined ? {} : { graphFingerprint: fingerprint }),
  };
}
