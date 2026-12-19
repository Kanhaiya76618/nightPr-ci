import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  HostLockHeldError,
  acquireHostLock,
  pidAlive,
  readHostLock,
  releaseHostLock,
  type HostLock,
} from "../src/supervisor/host-lock.js";

function lockFile(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), "nc-lock-")), "state", "host.lock");
}

function lock(pid: number, workerIds: string[] = ["h-w1"]): HostLock {
  return { pid, hostname: "h", workerIds, startedAt: "2026-12-19T00:00:00.000Z" };
}

describe("host lock", () => {
  it("takes a free lock and returns no previous holder", () => {
    const file = lockFile();
    expect(acquireHostLock(file, lock(100))).toBeUndefined();
    expect(readHostLock(file)).toEqual(lock(100));
  });

  it("replaces a stale lock and returns its worker ids", () => {
    const file = lockFile();
    acquireHostLock(file, lock(100, ["h-w1", "h-w2"]));
    const previous = acquireHostLock(file, lock(200), () => false);
    expect(previous?.workerIds).toEqual(["h-w1", "h-w2"]);
    expect(readHostLock(file)?.pid).toBe(200);
  });

  it("refuses a second start while the holder is alive", () => {
    const file = lockFile();
    acquireHostLock(file, lock(100));
    expect(() => acquireHostLock(file, lock(200), () => true)).toThrow(HostLockHeldError);
    expect(() => acquireHostLock(file, lock(200), () => true)).toThrow(/already running on this host \(pid 100\)/);
  });

  it("lets the same pid take its own lock again", () => {
    const file = lockFile();
    acquireHostLock(file, lock(100));
    expect(acquireHostLock(file, lock(100), () => true)?.pid).toBe(100);
  });

  it("treats an unreadable lock as absent", () => {
    const file = lockFile();
    acquireHostLock(file, lock(100));
    writeFileSync(file, "{broken");
    expect(readHostLock(file)).toBeUndefined();
    writeFileSync(file, JSON.stringify({ pid: "x" }));
    expect(readHostLock(file)).toBeUndefined();
  });

  it("releases only a lock this pid holds", () => {
    const file = lockFile();
    acquireHostLock(file, lock(100));
    releaseHostLock(file, 200);
    expect(existsSync(file)).toBe(true);
    releaseHostLock(file, 100);
    expect(existsSync(file)).toBe(false);
  });

  it("knows this process is alive and a made-up pid is not", () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(2_147_483_646)).toBe(false);
  });
});
