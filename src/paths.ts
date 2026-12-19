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
