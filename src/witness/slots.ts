import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BROWSER_SLOT_LEASE_MS, BROWSER_SLOT_POLL_MS, BROWSER_SLOTS } from "../constants.js";

/**
 * The host-wide `browserSlots` semaphore (docs/architecture.md §19.2): at most `limit` Chromium runs at once on
 * this host, shared by every worker process through one SQLite file (`BEGIN IMMEDIATE` makes each decision
 * atomic). Slots are leased fairly per workspace by weight, like cases. A holder that dies loses its slot when
 * its lease runs out; a live holder renews it.
 */
export interface SlotWaiter {
  readonly id: string;
  readonly workspaceId: string;
  readonly weight: number;
  readonly since: number;
}

/**
 * Who gets the next free slot: the workspace holding the fewest slots per unit of weight, and within it (or on
 * a tie) the waiter that has waited longest.
 */
export function pickNext(waiters: readonly SlotWaiter[], holders: readonly { workspaceId: string }[]): string | undefined {
  const held = (ws: string): number => holders.filter((h) => h.workspaceId === ws).length;
  const ranked = [...waiters].sort((a, b) => {
    const share = held(a.workspaceId) / a.weight - held(b.workspaceId) / b.weight;
    return share === 0 ? a.since - b.since : share;
  });
  return ranked[0]?.id;
}

export interface BrowserSlotsOptions {
  /** `state/browser-slots.sqlite` */
  readonly file: string;
  readonly limit?: number;
  readonly leaseMs?: number;
  readonly now?: () => number;
}

export interface SlotRequest {
  readonly id: string;
  readonly workspaceId: string;
  readonly weight: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS waiters (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, weight REAL NOT NULL, since INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS holders (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, expires INTEGER NOT NULL);
`;

export class BrowserSlots {
  private readonly db: DatabaseSync;
  private readonly limit: number;
  private readonly leaseMs: number;
  private readonly now: () => number;

  constructor(options: BrowserSlotsOptions) {
    mkdirSync(path.dirname(options.file), { recursive: true });
    this.db = new DatabaseSync(options.file);
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
    this.limit = options.limit ?? BROWSER_SLOTS;
    this.leaseMs = options.leaseMs ?? BROWSER_SLOT_LEASE_MS;
    this.now = options.now ?? Date.now;
  }

  /** Take a slot if one is free and this request is next in line; otherwise wait in line. */
  tryAcquire(req: SlotRequest): boolean {
    return this.transaction(() => {
      const now = this.now();
      this.db.prepare("DELETE FROM holders WHERE expires <= ?").run(now);
      if (this.db.prepare("SELECT 1 FROM holders WHERE id = ?").get(req.id) !== undefined) {
        return true;
      }
      this.db.prepare("INSERT OR IGNORE INTO waiters (id, workspace_id, weight, since) VALUES (?, ?, ?, ?)").run(req.id, req.workspaceId, req.weight, now);
      const holders = this.held();
      if (holders.length >= this.limit) {
        return false;
      }
      const waiters = (this.db.prepare("SELECT id, workspace_id, weight, since FROM waiters").all() as { id: string; workspace_id: string; weight: number; since: number }[])
        .map((w) => ({ id: w.id, workspaceId: w.workspace_id, weight: w.weight, since: w.since }));
      if (pickNext(waiters, holders) !== req.id) {
        return false;
      }
      this.db.prepare("DELETE FROM waiters WHERE id = ?").run(req.id);
      this.db.prepare("INSERT INTO holders (id, workspace_id, expires) VALUES (?, ?, ?)").run(req.id, req.workspaceId, now + this.leaseMs);
      return true;
    });
  }

  /** Wait in line until a slot is ours; returns the release. `wait` is how a waiter sleeps between looks. */
  async acquire(req: SlotRequest, wait: () => Promise<void> = () => new Promise((r) => setTimeout(r, BROWSER_SLOT_POLL_MS))): Promise<() => void> {
    while (!this.tryAcquire(req)) {
      await wait();
    }
    return () => this.release(req.id);
  }

  renew(id: string): void {
    this.db.prepare("UPDATE holders SET expires = ? WHERE id = ?").run(this.now() + this.leaseMs, id);
  }

  release(id: string): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM holders WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM waiters WHERE id = ?").run(id);
    });
  }

  /** Live holders (expired leases left out). */
  held(): { id: string; workspaceId: string }[] {
    return (this.db.prepare("SELECT id, workspace_id FROM holders WHERE expires > ? ORDER BY id").all(this.now()) as { id: string; workspace_id: string }[])
      .map((h) => ({ id: h.id, workspaceId: h.workspace_id }));
  }

  close(): void {
    this.db.close();
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
