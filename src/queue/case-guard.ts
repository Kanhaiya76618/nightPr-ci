import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * One live queue entry per case, enforced in `queue.sqlite` itself: a row per (workspace, case) under a PRIMARY KEY,
 * claimed in one statement, so two processes can never both put the same case on the queue (the Omega queue only
 * dedupes by its own key, and a restart uses a key of its own). The row's state says what the case is doing:
 * `active` (queued or leased), `parked` (Needs you) or `done`. Only a restart reopens a parked or done case.
 */
export type GuardState = "active" | "parked" | "done";

const SCHEMA = `CREATE TABLE IF NOT EXISTS nc_case_guard (
  workspace_id TEXT NOT NULL, case_id TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('active', 'parked', 'done')),
  updated_at INTEGER NOT NULL, PRIMARY KEY (workspace_id, case_id));`;

export class CaseGuard {
  private readonly db: DatabaseSync;

  constructor(databasePath: string | undefined, private readonly now: () => number = Date.now) {
    if (databasePath !== undefined && databasePath !== ":memory:") {
      mkdirSync(path.dirname(databasePath), { recursive: true });
    }
    this.db = new DatabaseSync(databasePath ?? ":memory:", { timeout: 5_000 });
    this.db.exec(SCHEMA);
  }

  get(workspaceId: string, caseId: string): { readonly state: GuardState; readonly updatedAt: number } | undefined {
    const row = this.db.prepare("SELECT state, updated_at AS updatedAt FROM nc_case_guard WHERE workspace_id = ? AND case_id = ?")
      .get(workspaceId, caseId) as { state: GuardState; updatedAt: number } | undefined;
    return row;
  }

  /** Claim a new case: true when this call created its row (no other entry exists). */
  claim(workspaceId: string, caseId: string): boolean {
    const r = this.db.prepare("INSERT INTO nc_case_guard (workspace_id, case_id, state, updated_at) VALUES (?, ?, 'active', ?) ON CONFLICT DO NOTHING")
      .run(workspaceId, caseId, this.now());
    return Number(r.changes) === 1;
  }

  /** Reopen a parked or done case (a restart): true when this call moved it to `active`. */
  reopen(workspaceId: string, caseId: string): boolean {
    const r = this.db.prepare("UPDATE nc_case_guard SET state = 'active', updated_at = ? WHERE workspace_id = ? AND case_id = ? AND state IN ('parked', 'done')")
      .run(this.now(), workspaceId, caseId);
    return Number(r.changes) === 1;
  }

  set(workspaceId: string, caseId: string, state: GuardState): void {
    this.db.prepare(`INSERT INTO nc_case_guard (workspace_id, case_id, state, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (workspace_id, case_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`)
      .run(workspaceId, caseId, state, this.now());
  }

  /** Undo a claim whose enqueue failed. */
  release(workspaceId: string, caseId: string): void {
    this.db.prepare("DELETE FROM nc_case_guard WHERE workspace_id = ? AND case_id = ? AND state = 'active'").run(workspaceId, caseId);
  }

  close(): void {
    this.db.close();
  }
}
