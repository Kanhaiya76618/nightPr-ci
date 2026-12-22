import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LogLine } from "../log/night-log.js";
import type { Paths } from "../paths.js";
import { STAGES } from "../schemas/case.js";
import { isStateEvent } from "../log/fenced-log.js";
import { caseStatusOf, endingFromWhy } from "./case-ending.js";
import { CASE_META_EVENT, NEEDS_YOU_MAX_CHARS, parseMeta, type CaseMeta } from "./case-meta.js";

/** Most events one projector pass reads per file, so a huge log never blocks the scheduler. */
const PROJECT_CHUNK_BYTES = 4 * 1024 * 1024;
/** Most rows any list query returns (pagination everywhere). */
export const MAX_PAGE = 200;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, night TEXT NOT NULL, case_id TEXT,
  ts TEXT NOT NULL, event TEXT NOT NULL, stage TEXT, line TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS events_ws_id ON events (workspace_id, id);
CREATE INDEX IF NOT EXISTS events_ws_case ON events (workspace_id, case_id, id);
CREATE TABLE IF NOT EXISTS cases (
  workspace_id TEXT NOT NULL, case_id TEXT NOT NULL, title TEXT NOT NULL, night TEXT NOT NULL,
  status TEXT NOT NULL, stage TEXT, pr_number INTEGER, resumed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, case_id));
CREATE INDEX IF NOT EXISTS cases_ws_night_status ON cases (workspace_id, night, status);
CREATE TABLE IF NOT EXISTS stages (
  workspace_id TEXT NOT NULL, case_id TEXT NOT NULL, stage TEXT NOT NULL, status TEXT NOT NULL, why TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (workspace_id, case_id, stage));
CREATE TABLE IF NOT EXISTS offsets (file TEXT PRIMARY KEY, offset INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS case_meta (
  workspace_id TEXT NOT NULL, case_id TEXT NOT NULL, meta TEXT NOT NULL, PRIMARY KEY (workspace_id, case_id));
CREATE TABLE IF NOT EXISTS case_lease (
  workspace_id TEXT NOT NULL, case_id TEXT NOT NULL, lease TEXT NOT NULL, PRIMARY KEY (workspace_id, case_id));
`;

/** Open `state/nc.sqlite` (WAL, busy timeout). `readonly` for the API, which never writes. */
export function openReadModel(paths: Paths, readonly = false): DatabaseSync {
  mkdirSync(paths.state, { recursive: true });
  if (readonly && !existsSync(paths.readModel)) {
    // Create the empty schema once, so the API can start before the first projection.
    openReadModel(paths).close();
  }
  const db = new DatabaseSync(paths.readModel, { readOnly: readonly });
  db.exec("PRAGMA busy_timeout = 5000;");
  if (!readonly) {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(SCHEMA);
  }
  return db;
}

const PR_PREFIX = "PR #";

export function prNumberOf(text: string): number | undefined {
  const at = text.indexOf(PR_PREFIX);
  if (at < 0) {
    return undefined;
  }
  let end = at + PR_PREFIX.length;
  while (end < text.length && text.charCodeAt(end) >= 48 && text.charCodeAt(end) <= 57) {
    end += 1;
  }
  const n = Number(text.slice(at + PR_PREFIX.length, end));
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** Apply one log line to the read model. */
export function applyLine(db: DatabaseSync, line: LogLine): void {
  db.prepare("INSERT INTO events (workspace_id, night, case_id, ts, event, stage, line) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(line.ws, line.night, line.caseId, line.ts, line.event, line.stage, JSON.stringify(line));
  if (line.caseId === null) {
    return;
  }
  db.prepare(`INSERT INTO cases (workspace_id, case_id, title, night, status, updated_at) VALUES (?, ?, ?, ?, 'pending', ?)
    ON CONFLICT (workspace_id, case_id) DO UPDATE SET updated_at = excluded.updated_at`).run(line.ws, line.caseId, line.caseId, line.night, line.ts);
  if (fencedOut(db, line)) {
    return;
  }
  applyCaseEvent(db, line);
}

/**
 * Fencing: a lease line makes its lease the case's current one; a state line carrying any other lease (a worker
 * that lost the case) is kept in the event log but does not change the case.
 */
function fencedOut(db: DatabaseSync, line: LogLine): boolean {
  if (line.lease === undefined) {
    return false;
  }
  if (line.event === "case.leased") {
    db.prepare(`INSERT INTO case_lease (workspace_id, case_id, lease) VALUES (?, ?, ?)
      ON CONFLICT (workspace_id, case_id) DO UPDATE SET lease = excluded.lease`).run(line.ws, line.caseId, line.lease);
    return false;
  }
  if (!isStateEvent(line.event, line.stage ?? undefined)) {
    return false;
  }
  const current = db.prepare("SELECT lease FROM case_lease WHERE workspace_id = ? AND case_id = ?").get(line.ws, line.caseId) as { lease: string } | undefined;
  return current !== undefined && current.lease !== line.lease;
}

/** Case and stage status changes for one line of a case. */
function applyCaseEvent(db: DatabaseSync, line: LogLine): void {
  const set = (sql: string, ...values: (string | number | null)[]): void => {
    db.prepare(`UPDATE cases SET ${sql} WHERE workspace_id = ? AND case_id = ?`).run(...values, line.ws, line.caseId);
  };
  const stage = (status: string): void => {
    db.prepare(`INSERT INTO stages (workspace_id, case_id, stage, status) VALUES (?, ?, ?, ?)
      ON CONFLICT (workspace_id, case_id, stage) DO UPDATE SET status = excluded.status`).run(line.ws, line.caseId, line.stage, status);
  };
  const pr = prNumberOf(`${line.what ?? ""} ${line.why ?? ""}`);
  if (pr !== undefined) {
    set("pr_number = ?", pr);
  }
  switch (line.event) {
    case "case.enqueued":
      set("title = ?", line.detail);
      break;
    case "stage.started":
      stage("running");
      set("status = 'running', stage = ?", line.stage);
      break;
    case "stage.finished":
      stage(line.detail === "" ? "done" : line.detail);
      break;
    case "stage.failed":
      stage("failed");
      break;
    case "narrate":
      if (line.stage !== null) {
        db.prepare(`INSERT INTO stages (workspace_id, case_id, stage, status, why) VALUES (?, ?, ?, 'running', ?)
          ON CONFLICT (workspace_id, case_id, stage) DO UPDATE SET why = excluded.why`).run(line.ws, line.caseId, line.stage, line.why ?? "");
      }
      if (line.stage === "deliver") {
        endingFromNarration(db, line);
      }
      break;
    case "case.resumed":
      set("resumed = 1");
      break;
    case CASE_META_EVENT:
      mergeMeta(db, line, parseMeta(line.detail));
      break;
    default:
      applyCaseEnd(db, line, set);
      break;
  }
}

type SetCase = (sql: string, ...values: (string | number | null)[]) => void;

/** How a case ended: done, failed, or waiting for a person (with why). */
function applyCaseEnd(db: DatabaseSync, line: LogLine, set: SetCase): void {
  if (line.event === "case.needs_person") {
    set("status = 'needs_person'");
    mergeMeta(db, line, { needsYou: line.detail.slice(0, NEEDS_YOU_MAX_CHARS) });
  } else if (line.event === "case.completed") {
    completeCase(db, line, set);
  } else if (line.event === "case.failed") {
    set("status = 'failed'");
  } else if (line.event === "case.restarted") {
    applyRestart(db, line);
    set("status = 'pending'");
  }
}

/**
 * A finished case: its status comes from how it ended (recorded by Deliver), so a case that fixed nothing is never
 * done; one that waits for a person gets that reason. Stages that never ran are skipped, not waiting.
 */
function completeCase(db: DatabaseSync, line: LogLine, set: SetCase): void {
  const meta = metaOf(db, line);
  const ended = meta?.ending === undefined ? "done" : caseStatusOf(meta.ending);
  set(`status = CASE WHEN EXISTS (SELECT 1 FROM stages s WHERE s.workspace_id = cases.workspace_id AND s.case_id = cases.case_id
    AND s.status = 'needs_person') THEN 'needs_person' ELSE ? END`, ended);
  if (ended === "needs_person" && meta?.needsYou === undefined && meta?.endingWhy !== undefined) {
    mergeMeta(db, line, { needsYou: meta.endingWhy });
  }
  for (const stage of STAGES) {
    db.prepare(`INSERT INTO stages (workspace_id, case_id, stage, status) VALUES (?, ?, ?, 'skipped')
      ON CONFLICT (workspace_id, case_id, stage) DO UPDATE SET status = 'skipped' WHERE stages.status = 'pending'`).run(line.ws, line.caseId, stage);
  }
}

/**
 * A night log written before Deliver recorded `ending`: the Courier's narrated reason (its own words for each outcome,
 * never the case title) says how the case ended. A recorded ending always wins.
 */
function endingFromNarration(db: DatabaseSync, line: LogLine): void {
  const why = line.why ?? "";
  if (why !== "" && metaOf(db, line)?.ending === undefined) {
    mergeMeta(db, line, { ending: endingFromWhy(why), endingWhy: why.slice(0, NEEDS_YOU_MAX_CHARS) });
  }
}

function metaOf(db: DatabaseSync, line: LogLine): CaseMeta | undefined {
  const row = db.prepare("SELECT meta FROM case_meta WHERE workspace_id = ? AND case_id = ?").get(line.ws, line.caseId) as { meta: string } | undefined;
  return row === undefined ? undefined : parseMeta(row.meta);
}

/** What a restart forgets: why it waited for a person, and how it ended. */
const RESTART_CLEARS: ReadonlySet<string> = new Set(["needsYou", "ending", "endingWhy"]);

/** A restart: out of Needs you, and the chosen stage and every later one wait to run again. */
function applyRestart(db: DatabaseSync, line: LogLine): void {
  const from = STAGES.indexOf(line.stage as (typeof STAGES)[number]);
  const again = from < 0 ? [] : STAGES.slice(from);
  for (const stage of again) {
    db.prepare("UPDATE stages SET status = 'pending', why = '' WHERE workspace_id = ? AND case_id = ? AND stage = ?").run(line.ws, line.caseId, stage);
  }
  const old = db.prepare("SELECT meta FROM case_meta WHERE workspace_id = ? AND case_id = ?").get(line.ws, line.caseId) as { meta: string } | undefined;
  if (old !== undefined) {
    const rest = Object.fromEntries(Object.entries(parseMeta(old.meta) ?? {}).filter(([k]) => !RESTART_CLEARS.has(k)));
    db.prepare("UPDATE case_meta SET meta = ? WHERE workspace_id = ? AND case_id = ?").run(JSON.stringify(rest), line.ws, line.caseId);
  }
}

/** Merge a `case.meta` line into the case's meta (later fields win; a field a line leaves out is kept). */
function mergeMeta(db: DatabaseSync, line: LogLine, meta: CaseMeta | undefined): void {
  if (meta === undefined) {
    return;
  }
  const old = db.prepare("SELECT meta FROM case_meta WHERE workspace_id = ? AND case_id = ?").get(line.ws, line.caseId) as { meta: string } | undefined;
  const merged = { ...(old === undefined ? {} : parseMeta(old.meta)), ...meta };
  db.prepare(`INSERT INTO case_meta (workspace_id, case_id, meta) VALUES (?, ?, ?)
    ON CONFLICT (workspace_id, case_id) DO UPDATE SET meta = excluded.meta`).run(line.ws, line.caseId, JSON.stringify(merged));
}

/**
 * The projector: read new lines from every `runs/<ws>/*.jsonl` (resuming at the stored byte offset, whole lines
 * only) into the read model, in one transaction per file. Returns the number of lines applied.
 */
export function project(paths: Paths, db: DatabaseSync, workspaceIds: readonly string[]): number {
  let applied = 0;
  for (const ws of workspaceIds) {
    const dir = path.dirname(paths.runLog(ws, "2000-01-01"));
    if (!existsSync(dir)) {
      continue;
    }
    for (const name of readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort((a, b) => a.localeCompare(b))) {
      applied += projectFile(db, path.join(dir, name));
    }
  }
  return applied;
}

function projectFile(db: DatabaseSync, file: string): number {
  const row = db.prepare("SELECT offset FROM offsets WHERE file = ?").get(file) as { offset: number } | undefined;
  const start = row?.offset ?? 0;
  const size = statSync(file).size;
  if (size <= start) {
    return 0;
  }
  const length = Math.min(size - start, PROJECT_CHUNK_BYTES);
  const buf = Buffer.alloc(length);
  const fd = openSync(file, "r");
  try {
    readSync(fd, buf, 0, length, start);
  } finally {
    closeSync(fd);
  }
  const text = buf.toString("utf8");
  const end = text.lastIndexOf("\n");
  if (end < 0) {
    return 0;
  }
  const lines = text.slice(0, end).split("\n").filter((l) => l.trim().length > 0);
  db.exec("BEGIN");
  try {
    for (const l of lines) {
      applyLine(db, JSON.parse(l) as LogLine);
    }
    db.prepare("INSERT INTO offsets (file, offset) VALUES (?, ?) ON CONFLICT (file) DO UPDATE SET offset = excluded.offset")
      .run(file, start + Buffer.byteLength(text.slice(0, end + 1)));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return lines.length;
}

export interface CaseRow extends CaseMeta {
  readonly caseId: string;
  readonly title: string;
  readonly night: string;
  readonly status: string;
  readonly stage: string | null;
  readonly prNumber: number | null;
  readonly resumed: boolean;
  readonly updatedAt: string;
}

const CASE_COLUMNS = "c.case_id AS caseId, c.title, c.night, c.status, c.stage, c.pr_number AS prNumber, c.resumed, c.updated_at AS updatedAt";

/** Cases with their meta; a read model written before `case_meta` existed has none yet. */
function casesFrom(db: DatabaseSync): string {
  const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'case_meta'").get() !== undefined;
  return hasMeta
    ? `SELECT ${CASE_COLUMNS}, m.meta AS meta FROM cases c LEFT JOIN case_meta m ON m.workspace_id = c.workspace_id AND m.case_id = c.case_id`
    : `SELECT ${CASE_COLUMNS}, NULL AS meta FROM cases c`;
}

function toCase(row: Record<string, unknown>): CaseRow {
  const { meta, ...rest } = row;
  const parsed = typeof meta === "string" ? parseMeta(meta) : undefined;
  return { ...parsed, ...(rest as unknown as CaseRow), resumed: rest["resumed"] === 1 };
}

/** One workspace's cases, newest first. Every query names the workspace. */
export function listCases(db: DatabaseSync, workspaceId: string, limit = 50, offset = 0): CaseRow[] {
  const rows = db.prepare(`${casesFrom(db)} WHERE c.workspace_id = ? ORDER BY c.updated_at DESC LIMIT ? OFFSET ?`)
    .all(workspaceId, Math.min(limit, MAX_PAGE), offset) as Record<string, unknown>[];
  return rows.map(toCase);
}

export interface CaseDetail extends CaseRow {
  readonly stages: readonly { readonly stage: string; readonly status: string; readonly why: string }[];
  readonly narration: readonly LogLine[];
  readonly frames: readonly FrameRef[];
}

/** A case with its seven stages (unstarted ones `pending`) and its narration; undefined if not in this workspace. */
export function getCase(db: DatabaseSync, workspaceId: string, caseId: string): CaseDetail | undefined {
  const row = db.prepare(`${casesFrom(db)} WHERE c.workspace_id = ? AND c.case_id = ?`).get(workspaceId, caseId) as Record<string, unknown> | undefined;
  if (row === undefined) {
    return undefined;
  }
  const stageRows = db.prepare("SELECT stage, status, why FROM stages WHERE workspace_id = ? AND case_id = ?").all(workspaceId, caseId) as { stage: string; status: string; why: string }[];
  const stages = STAGES.map((s) => stageRows.find((r) => r.stage === s) ?? { stage: s, status: "pending", why: "" });
  const narration = (db.prepare("SELECT line FROM events WHERE workspace_id = ? AND case_id = ? AND event = 'narrate' ORDER BY id LIMIT ?")
    .all(workspaceId, caseId, MAX_PAGE) as { line: string }[]).map((r) => JSON.parse(r.line) as LogLine);
  const frames = (db.prepare("SELECT ts, line FROM events WHERE workspace_id = ? AND case_id = ? AND event = 'witness.frame' ORDER BY id LIMIT ?")
    .all(workspaceId, caseId, MAX_FRAMES) as { ts: string; line: string }[]).flatMap((r) => frameOf(r.ts, (JSON.parse(r.line) as LogLine).detail));
  return { ...toCase(row), stages, narration, frames };
}

/** Most frames a case detail lists (after thinning, a long journey still fits). */
export const MAX_FRAMES = 2_000;

export interface FrameRef {
  readonly ts: string;
  readonly url: string;
  readonly label: string;
  readonly journey: string;
}

/** A `witness.frame` line's URL (`/api/ws/<ws>/cases/<id>/frames/<label>/<journey>/<ts>.jpg`) as a frame reference. */
export function frameOf(ts: string, url: string): FrameRef[] {
  const parts = url.split("/");
  const at = parts.indexOf("frames");
  const label = parts[at + 1];
  const journey = parts[at + 2];
  return at < 0 || label === undefined || journey === undefined ? [] : [{ ts, url, label, journey }];
}

/** Events after `afterId` for one workspace (SSE backlog and live tail). */
export function eventsAfter(db: DatabaseSync, workspaceId: string, afterId: number, limit = MAX_PAGE): { id: number; line: LogLine }[] {
  return (db.prepare("SELECT id, line FROM events WHERE workspace_id = ? AND id > ? ORDER BY id LIMIT ?").all(workspaceId, afterId, limit) as { id: number; line: string }[])
    .map((r) => ({ id: r.id, line: JSON.parse(r.line) as LogLine }));
}
