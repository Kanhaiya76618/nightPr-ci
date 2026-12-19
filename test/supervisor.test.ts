import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOST_LOG_WS, Paths } from "../src/paths.js";
import { CaseQueue } from "../src/queue/case-queue.js";
import { ConfigSchema } from "../src/schemas/config.js";
import { acquireHostLock } from "../src/supervisor/host-lock.js";
import { defaultWorkerCount, restartDelay, runSupervisor, workerIds } from "../src/supervisor/supervisor.js";
import { readLog, waitFor } from "./helpers.js";

const config = ConfigSchema.parse({ workspaces: [{ id: "team-a" }] });

/** A child that runs until SIGTERM, and one that dies at once (to be restarted). */
const STAYS = ["-e", "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);"];
const DIES = ["-e", "process.exit(3)"];

afterEach(() => {
  vi.restoreAllMocks();
});

function freshPaths(): Paths {
  return new Paths(mkdtempSync(path.join(tmpdir(), "nc-sup-")));
}

describe("supervisor helpers", () => {
  it("doubles the restart delay up to 30 s", () => {
    expect([0, 1, 2, 3].map(restartDelay)).toEqual([500, 1_000, 2_000, 4_000]);
    expect(restartDelay(20)).toBe(30_000);
    expect(restartDelay(-1)).toBe(500);
  });

  it("makes stable, safe worker ids per host", () => {
    expect(workerIds(2, "Kanhaiyas-MacBook-Air.local")).toEqual(["kanhaiyas-macbook-air-local-w1", "kanhaiyas-macbook-air-local-w2"]);
    expect(workerIds(1, "___")).toEqual(["host-w1"]);
    expect(workerIds(3)).toEqual(workerIds(3));
    expect(workerIds(1, "--a--b--")).toEqual(["a--b-w1"]);
  });

  it("cleans a long hostile hostname quickly (no backtracking)", () => {
    const hostile = `a${"-".repeat(100_000)}a`;
    const start = performance.now();
    expect(workerIds(1, hostile)[0]).toBe(`${hostile}-w1`);
    expect(workerIds(1, `${"-".repeat(100_000)}!`)).toEqual(["host-w1"]);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it("runs between 1 and 8 workers by default", () => {
    const n = defaultWorkerCount();
    expect(n).toBeGreaterThanOrEqual(1);
    expect(n).toBeLessThanOrEqual(8);
  });
});

describe("runSupervisor", () => {
  it("starts every child, restarts one that dies, and stops on state/STOP", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const paths = freshPaths();
    const running = runSupervisor({
      paths,
      config,
      workers: 1,
      childArgs: (role) => (role === "worker" ? DIES : STAYS),
    });
    await waitFor(() => readLog(paths, HOST_LOG_WS).filter((l) => l.event === "child.exited").length >= 2);
    expect(existsSync(paths.hostLock)).toBe(true);
    writeFileSync(paths.stopFile, "stop\n");
    await running;

    const events = readLog(paths, HOST_LOG_WS);
    const started = events.filter((l) => l.event === "child.started").map((l) => l.detail.split(" ")[0]);
    expect(started.slice(0, 3)).toEqual(["api", "scheduler", workerIds(1)[0]]);
    expect(events.find((l) => l.event === "child.exited")?.detail).toMatch(/exited \(3\); restart in 500 ms/);
    expect(events.at(-1)?.event).toBe("supervisor.stopped");
    expect(existsSync(paths.hostLock)).toBe(false);
    expect(existsSync(paths.stopFile)).toBe(false);
  });

  it("refuses to start while another live supervisor holds the lock", async () => {
    const paths = freshPaths();
    acquireHostLock(paths.hostLock, { pid: process.ppid, hostname: "h", workerIds: [], startedAt: "" });
    await expect(runSupervisor({ paths, config, workers: 1, childArgs: () => STAYS })).rejects.toThrow(/already running/);
  });

  it("says it is waiting for a dead worker's lease, then that it expired", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const paths = freshPaths();
    mkdirSync(paths.state, { recursive: true });
    const [workerId] = workerIds(1);
    // A lease taken 14 s ago by this host's worker: it expires in about 1 s.
    const queue = new CaseQueue({ workspaces: config.workspaces, databasePath: paths.queue, now: () => Date.now() - 14_000 });
    queue.enqueue({ caseId: "0123456789ab", workspaceId: "team-a", repo: "repo", kind: "unknown", title: "t", night: "2026-12-19" });
    expect(queue.leaseNext(workerId ?? "")).toBeDefined();
    queue.close();

    const running = runSupervisor({ paths, config, workers: 1, childArgs: () => STAYS });
    await waitFor(() => readLog(paths, HOST_LOG_WS).some((l) => l.event === "lease.expired"));
    writeFileSync(paths.stopFile, "stop\n");
    await running;
    const waiting = readLog(paths, HOST_LOG_WS).find((l) => l.event === "lease.waiting");
    expect(waiting?.detail).toBe("waiting for the old lease to expire (<= 15 s): team-a/0123456789ab");
  });
});
