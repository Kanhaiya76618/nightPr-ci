import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const HostLockSchema = z.object({
  pid: z.number().int(),
  hostname: z.string(),
  workerIds: z.array(z.string()),
  startedAt: z.string(),
});
export type HostLock = z.infer<typeof HostLockSchema>;

export class HostLockHeldError extends Error {
  constructor(readonly pid: number) {
    super(`NightCrawler is already running on this host (pid ${pid}); run "nightcrawler stop" first`);
  }
}

/**
 * Take `state/host.lock`. A lock left by a dead supervisor (a `kill -9`) is stale and is replaced; its worker
 * ids are returned so the supervisor can wait for their leases. A live holder means a second start: refused.
 */
export function acquireHostLock(file: string, lock: HostLock, isAlive: (pid: number) => boolean = pidAlive): HostLock | undefined {
  const previous = readHostLock(file);
  if (previous !== undefined && previous.pid !== lock.pid && isAlive(previous.pid)) {
    throw new HostLockHeldError(previous.pid);
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(lock));
  renameSync(`${file}.tmp`, file);
  return previous;
}

export function readHostLock(file: string): HostLock | undefined {
  if (!existsSync(file)) {
    return undefined;
  }
  const parsed = HostLockSchema.safeParse(safeJson(readFileSync(file, "utf8")));
  return parsed.success ? parsed.data : undefined;
}

export function releaseHostLock(file: string, pid: number): void {
  if (readHostLock(file)?.pid === pid) {
    rmSync(file, { force: true });
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
