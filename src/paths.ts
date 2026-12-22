import path from "node:path";
import { fileURLToPath } from "node:url";
import { IdSchema } from "./schemas/config.js";
import { CaseIdSchema } from "./schemas/case.js";

/**
 * Every on-disk location (docs/architecture.md §10). Workspace and case ids are validated before they
 * become path segments, so no id can escape its folder.
 */
export class Paths {
  constructor(readonly root: string) {}

  get state(): string {
    return path.join(this.root, "state");
  }
  get hostLock(): string {
    return path.join(this.state, "host.lock");
  }
  get stopFile(): string {
    return path.join(this.state, "STOP");
  }
  get queue(): string {
    return path.join(this.state, "queue.sqlite");
  }
  get journal(): string {
    return path.join(this.state, "journal.sqlite");
  }
  get controlRoot(): string {
    return path.join(this.state, "control");
  }
  controlDir(workspaceId: string): string {
    return path.join(this.controlRoot, ws(workspaceId));
  }
  checkpoint(workspaceId: string, caseId: string): string {
    return path.join(this.state, "checkpoints", ws(workspaceId), `${CaseIdSchema.parse(caseId)}.json`);
  }
  /** Side effects recorded by the replay GitHub (keyless mode). */
  replayGithub(workspaceId: string): string {
    return path.join(this.state, "replay-github", ws(workspaceId), "effects.jsonl");
  }
  /** Per-workspace HMAC-chained audit ledger (Omega FileOmegaAuditLogStore). */
  audit(workspaceId: string): string {
    return path.join(this.state, "audit", `${ws(workspaceId)}.ledger`);
  }
  /** The ledger's HMAC key when NC_AUDIT_HMAC_KEY is not set (created 0600). */
  get auditKey(): string {
    return path.join(this.state, "audit", "hmac.key");
  }
  /** Omega's home (its store key for encrypted files such as subagent sessions). */
  get omegaHome(): string {
    return path.join(this.state, "omega-home");
  }
  subagentSessions(workspaceId: string): string {
    return path.join(this.state, "subagents", ws(workspaceId), "sessions.json");
  }
  /** Git worktree for a case branch. */
  work(workspaceId: string, caseId: string): string {
    return path.join(this.root, "work", ws(workspaceId), CaseIdSchema.parse(caseId));
  }
  /** Files Tirion reads and writes for a case: task, result JSON, MCP config. */
  caseDir(workspaceId: string, caseId: string): string {
    return path.join(this.state, "cases", ws(workspaceId), CaseIdSchema.parse(caseId));
  }
  /** Omega FileMemoryStore with the Historian's lessons for one repo. */
  memory(workspaceId: string, repo: string): string {
    return path.join(this.state, "memory", ws(workspaceId), `${IdSchema.parse(repo)}.json`);
  }
  /** Omega promotion ledger (hash-chained decisions) per workspace. */
  promotions(workspaceId: string): string {
    return path.join(this.state, "promotions", `${ws(workspaceId)}.jsonl`);
  }
  /** Morning report for one night. */
  report(workspaceId: string, night: string): string {
    return path.join(this.root, "reports", ws(workspaceId), `${night}.md`);
  }
  /** The API's SQLite read model. */
  get readModel(): string {
    return path.join(this.state, "nc.sqlite");
  }
  /** Signed-in web sessions: token hashes, never tokens. */
  get sessions(): string {
    return path.join(this.state, "sessions.sqlite");
  }
  /** Witness evidence for a case: screenshots, videos, traces and `frames/<label>/<journey>/<ts>.jpg`. */
  evidence(workspaceId: string, caseId: string): string {
    return path.join(this.root, "evidence", ws(workspaceId), CaseIdSchema.parse(caseId));
  }
  /** The Witness journal of a case: every frame and browser action, one JSON line each (written by the runner). */
  witnessJournal(workspaceId: string, caseId: string): string {
    return path.join(this.evidence(workspaceId, caseId), "witness.jsonl");
  }
  /** The host-wide browserSlots semaphore, shared by every worker process. */
  get browserSlots(): string {
    return path.join(this.state, "browser-slots.sqlite");
  }
  /** The last nightly run the scheduler started for a workspace (its due time). */
  nightRun(workspaceId: string): string {
    return path.join(this.state, "nights", `${ws(workspaceId)}.json`);
  }
  /** ETag cache for read-only GitHub calls. */
  etagCache(workspaceId: string): string {
    return path.join(this.state, "etags", `${ws(workspaceId)}.json`);
  }
  /** The repo's shared Maven cache: one folder per pom sha256, reused by every case with the same poms. */
  mavenCache(workspaceId: string, repo: string): string {
    return path.join(this.root, "cache", ws(workspaceId), IdSchema.parse(repo), "m2");
  }
  /** Per-run scratch folders of the dependency prefetch (a copy of the poms; deleted after each run). */
  mavenScratch(workspaceId: string, repo: string): string {
    return path.join(this.root, "cache", ws(workspaceId), IdSchema.parse(repo), "scratch");
  }
  mirror(workspaceId: string, repo: string): string {
    return path.join(this.root, "cache", ws(workspaceId), "mirrors", `${IdSchema.parse(repo)}.git`);
  }
  runLog(workspaceId: string, night: string): string {
    return path.join(this.root, "runs", workspaceId === HOST_LOG_WS ? HOST_LOG_WS : ws(workspaceId), `${night}.jsonl`);
  }
}

/** The repository root: this file is `src/paths.ts` or `dist/paths.js`, one level below it. */
export function packageRoot(): string {
  return fileURLToPath(new URL("../", import.meta.url));
}

/** Host-level lines (supervisor, api) that belong to no single workspace. */
export const HOST_LOG_WS = "_host";

function ws(id: string): string {
  return IdSchema.parse(id);
}
