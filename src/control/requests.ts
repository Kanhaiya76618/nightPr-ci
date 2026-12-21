import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Paths } from "../paths.js";
import { CaseIdSchema, STAGES, type StageName } from "../schemas/case.js";
import { IdSchema } from "../schemas/config.js";

/**
 * Control requests: small files the CLI (and later the API) writes and the scheduler picks up. Nothing that
 * changes state goes straight from a user command into the queue or a worker.
 */
export const RunNowRequestSchema = z.strictObject({
  type: z.literal("run-now"),
  workspaceId: IdSchema,
  repo: IdSchema,
  requestedAt: z.string(),
});
export type RunNowRequest = z.infer<typeof RunNowRequestSchema>;

/** Run a failed, Needs-you or finished case again from a stage (`nightcrawler restart-from`, or the case page). */
export const RestartFromRequestSchema = z.strictObject({
  type: z.literal("restart-from"),
  workspaceId: IdSchema,
  caseId: CaseIdSchema,
  stage: z.enum(STAGES),
  requestedAt: z.string(),
});
export type RestartFromRequest = z.infer<typeof RestartFromRequestSchema>;

export const ControlRequestSchema = z.discriminatedUnion("type", [RunNowRequestSchema, RestartFromRequestSchema]);
export type ControlRequest = z.infer<typeof ControlRequestSchema>;

export interface PendingRequest {
  readonly file: string;
  readonly request: ControlRequest | undefined;
  readonly error?: string;
}

function writeRequest(paths: Paths, request: ControlRequest, now: Date): string {
  const dir = paths.controlDir(request.workspaceId);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${now.getTime()}-${process.pid}-${request.type}.json`);
  writeFileSync(`${file}.tmp`, JSON.stringify(request));
  renameSync(`${file}.tmp`, file);
  return file;
}

export function writeRunNow(paths: Paths, workspaceId: string, repo: string, now: Date = new Date()): string {
  return writeRequest(paths, RunNowRequestSchema.parse({ type: "run-now", workspaceId, repo, requestedAt: now.toISOString() }), now);
}

export function writeRestartFrom(paths: Paths, workspaceId: string, caseId: string, stage: StageName, now: Date = new Date()): string {
  return writeRequest(paths, RestartFromRequestSchema.parse({ type: "restart-from", workspaceId, caseId, stage, requestedAt: now.toISOString() }), now);
}

/** Requests waiting in one workspace's folder, oldest first. A request for another workspace is refused. */
export function pendingRequests(paths: Paths, workspaceId: string): PendingRequest[] {
  const dir = paths.controlDir(workspaceId);
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => parseRequest(path.join(dir, name), workspaceId));
}

export function markRequest(file: string, outcome: "done" | "rejected"): void {
  renameSync(file, `${file}.${outcome}`);
}

function parseRequest(file: string, workspaceId: string): PendingRequest {
  try {
    const request = ControlRequestSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    if (request.workspaceId !== workspaceId) {
      return { file, request: undefined, error: "request names another workspace" };
    }
    return { file, request };
  } catch (error) {
    return { file, request: undefined, error: error instanceof Error ? error.message : String(error) };
  }
}
