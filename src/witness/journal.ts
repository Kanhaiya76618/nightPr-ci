import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { WITNESS_VIEWPORT } from "../constants.js";
import { WITNESS_FRAME_FILE } from "./journal-writer.js";

/**
 * Reading the Witness journal (`evidence/<ws>/<caseId>/witness.jsonl`): only records naming this workspace and
 * case, only the latest run of each journey and build (a rerun after a crash replaces the cut run), and only
 * frames that were not dropped by the per-case cap. Frames come back as API URLs, never bytes.
 */
const ids = {
  workspaceId: z.string(),
  caseId: z.string(),
  label: z.enum(["before", "after"]),
  journey: z.string(),
};

const TargetSchema = z.object({ role: z.string(), name: z.string() });

export const WitnessRecordSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("run"), ...ids, ts: z.number(), runId: z.string().optional(), viewport: z.object({ width: z.number(), height: z.number() }) }),
  z.object({ kind: z.literal("frame"), ...ids, ts: z.number(), file: z.string().regex(WITNESS_FRAME_FILE) }),
  z.object({ kind: z.literal("drop"), ...ids, ts: z.number(), file: z.string().regex(WITNESS_FRAME_FILE) }),
  z.object({
    kind: z.literal("action"), ...ids, ts: z.number(), step: z.number().int(), url: z.string(), title: z.string().optional(),
    action: z.enum(["goto", "click", "type", "assert", "screenshot"]), target: TargetSchema.optional(), value: z.string().optional(),
    x: z.number().optional(), y: z.number().optional(), result: z.enum(["pass", "fail"]), note: z.string().optional(), frame: z.string().optional(),
  }),
]);
export type WitnessRecord = z.infer<typeof WitnessRecordSchema>;
type ActionRecord = Extract<WitnessRecord, { kind: "action" }>;

export interface WitnessFrame {
  readonly ts: number;
  readonly file: string;
  readonly url: string;
  readonly label: "before" | "after";
  readonly journey: string;
}

export interface WitnessRun {
  readonly frames: readonly WitnessFrame[];
  readonly actions: readonly Omit<ActionRecord, "kind">[];
  readonly viewport: { readonly width: number; readonly height: number };
}

/** A frame file's URL on the API (the static evidence route). */
export function witnessFrameUrl(workspaceId: string, caseId: string, file: string): string {
  return `/api/ws/${workspaceId}/cases/${caseId}/${file}`;
}

function parse(line: string): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return undefined;
  }
}

/** Valid records of this workspace's case, in order; anything else (another workspace, a torn line) is skipped. */
export function parseWitnessLines(text: string, workspaceId: string, caseId: string): WitnessRecord[] {
  return text.split("\n").flatMap((line) => {
    const r = line.trim() === "" ? undefined : WitnessRecordSchema.safeParse(parse(line));
    return r?.success === true && r.data.workspaceId === workspaceId && r.data.caseId === caseId ? [r.data] : [];
  });
}

export function witnessRun(records: readonly WitnessRecord[], workspaceId: string, caseId: string): WitnessRun {
  const key = (r: WitnessRecord): string => `${r.label}/${r.journey}`;
  const lastRun = new Map<string, number>();
  let viewport: WitnessRun["viewport"] = { width: WITNESS_VIEWPORT.width, height: WITNESS_VIEWPORT.height };
  records.forEach((r, i) => {
    if (r.kind === "run") {
      lastRun.set(key(r), i);
      viewport = r.viewport;
    }
  });
  const dropped = new Set(records.flatMap((r) => (r.kind === "drop" ? [r.file] : [])));
  const current = (r: WitnessRecord, i: number): boolean => i > (lastRun.get(key(r)) ?? -1);
  const frames = records.flatMap((r, i): WitnessFrame[] => (r.kind === "frame" && current(r, i) && !dropped.has(r.file)
    ? [{ ts: r.ts, file: r.file, url: witnessFrameUrl(workspaceId, caseId, r.file), label: r.label, journey: r.journey }]
    : []));
  const actions = records.flatMap((r, i) => {
    if (r.kind !== "action" || !current(r, i)) {
      return [];
    }
    const { kind, ...action } = r;
    return kind === "action" ? [action] : [];
  });
  return { frames, actions, viewport };
}

export function readWitnessRun(file: string, workspaceId: string, caseId: string): WitnessRun {
  return witnessRun(existsSync(file) ? parseWitnessLines(readFileSync(file, "utf8"), workspaceId, caseId) : [], workspaceId, caseId);
}
