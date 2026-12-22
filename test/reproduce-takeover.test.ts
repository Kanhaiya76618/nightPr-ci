import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NightLog, type LogLine } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { caseFromFixture, fixtureDir, loadFixture } from "../src/replay/fixture.js";
import { replayPorts } from "../src/replay/ports.js";
import {
  SandboxLeaseRefused,
  hostId,
  recordSandboxOwner,
  recoverStaleSandbox,
  sourceRootLeasePath,
} from "../src/reproduce/sandbox-recovery.js";
import type { CasePorts } from "../src/stages/context.js";
import { ReplayGithub, duplicateEffects, readEffects } from "../src/tools/replay-github.js";
import type { DockerRun } from "../src/witness/witness.js";
import { runCase } from "../src/workflow/run-case.js";

const WS = "petclinic-team";
const REPO = "petclinic-night";
const STARTED_AT = 1_700_000_000_000;

let paths: Paths;
let journal: SqliteOmegaDurableTaskJournalStore;
let savedTmp: string | undefined;

beforeEach(async () => {
  savedTmp = process.env["TMPDIR"];
  // Omega's lease lives under os.tmpdir(); give each test its own.
  process.env["TMPDIR"] = mkdtempSync(path.join(tmpdir(), "nc-lease-tmp-"));
  paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-takeover-")));
  journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
});

afterEach(() => {
  journal.close();
  if (savedTmp === undefined) {
    delete process.env["TMPDIR"];
  } else {
    process.env["TMPDIR"] = savedTmp;
  }
});

/** A pid that really existed on this host and has exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  if (child.pid === undefined) {
    throw new Error("could not start a child process");
  }
  return child.pid;
}

/** The lease file Omega 1.5.0's DockerSandbox writes (same path, mode and fields). */
function writeOmegaLease(worktree: string, pid: number, processStartedAtMs = STARTED_AT): string {
  const file = sourceRootLeasePath(worktree);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify({ canonicalRoot: realpathSync(worktree), pid, processStartedAtMs, nonce: "n-1" })}\n`, { mode: 0o600 });
  return file;
}

interface FakeDocker {
  readonly run: DockerRun;
  readonly calls: string[][];
  readonly removed: string[];
}

/** docker ps / inspect / rm over a fixed set of Omega source containers and their bind mounts. */
function fakeDocker(containers: Record<string, string>): FakeDocker {
  const calls: string[][] = [];
  const removed: string[] = [];
  const run: DockerRun = async (args) => {
    calls.push(args);
    const [cmd] = args;
    const id = args.at(-1) ?? "";
    if (cmd === "ps") {
      return { code: 0, stdout: Object.keys(containers).filter((c) => !removed.includes(c)).join("\n"), stderr: "" };
    }
    if (cmd === "inspect") {
      return { code: 0, stdout: JSON.stringify([{ Type: "bind", Source: containers[id], Destination: "/workspace" }]), stderr: "" };
    }
    if (cmd === "rm") {
      removed.push(id);
      return { code: 0, stdout: id, stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected docker ${args.join(" ")}` };
  };
  return { run, calls, removed };
}

function github(): ReplayGithub {
  return new ReplayGithub({ file: paths.replayGithub(WS), workspaceId: WS, latencyMs: 0 });
}

function logLines(): LogLine[] {
  const dir = path.dirname(paths.runLog(WS, "2000-01-01"));
  return readdirSync(dir)
    .flatMap((f) => readFileSync(path.join(dir, f), "utf8").split("\n"))
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as LogLine);
}

const fixture = () => loadFixture(fixtureDir(WS, REPO));

/**
 * The first worker: test-run-1 is inside the sandbox (lease and container held) when the worker is killed.
 * It wrote the owner record and Omega wrote the lease, both for `ownerPid`; the run never returns.
 */
async function killMidReproduce(ownerPid: number): Promise<{ worktree: string; caseDir: string; caseId: string }> {
  const payload = caseFromFixture(WS, REPO, fixture(), new Date());
  const worktree = paths.work(WS, payload.caseId);
  const caseDir = paths.caseDir(WS, payload.caseId);
  mkdirSync(worktree, { recursive: true });
  let inside: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    inside = resolve;
  });
  const base = replayPorts(fixture());
  const ports: CasePorts = {
    ...base,
    runTests: async (n) => {
      recordSandboxOwner(caseDir, worktree, { pid: ownerPid, processStartedAtMs: STARTED_AT });
      writeOmegaLease(worktree, ownerPid);
      inside();
      return n === 1 ? new Promise(() => undefined) : base.runTests(n);
    },
  };
  void runCase(payload, { paths, journal, github: github(), log: new NightLog(paths, WS), fixture: fixture(), ports });
  await reached;
  return { worktree, caseDir, caseId: payload.caseId };
}

/** The restarted worker's ports: test runs refuse a foreign lease exactly as Omega's DockerSandbox does. */
function restartedPorts(worktree: string, caseDir: string, docker: FakeDocker, runs: number[]): CasePorts {
  const base = replayPorts(fixture());
  return {
    ...base,
    runTests: async (n) => {
      const lease = sourceRootLeasePath(worktree);
      if (existsSync(lease)) {
        const { pid } = JSON.parse(readFileSync(lease, "utf8")) as { pid: number };
        throw new Error(`DockerSandbox source root has a foreign stale lease owned by process ${pid}; cross-process sharing or automatic stale-lease reclamation is unsupported.`);
      }
      runs.push(n);
      return base.runTests(n);
    },
    recoverSandbox: () => recoverStaleSandbox({ worktree, caseDir, docker: docker.run }),
  };
}

describe("kill a worker mid-Reproduce, then restart", () => {
  it("clears the dead worker's lease and container, reruns the step, finishes the case with no duplicate", async () => {
    const dead = deadPid();
    const { worktree, caseDir, caseId } = await killMidReproduce(dead);
    const leftover = fakeDocker({ "c-dead": worktree, "c-other-case": path.join(paths.root, "work", WS, "other") });
    const runs: number[] = [];

    const journal2 = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
    try {
      const payload = caseFromFixture(WS, REPO, fixture(), new Date());
      const outcome = await runCase(payload, {
        paths, journal: journal2, github: github(), log: new NightLog(paths, WS), fixture: fixture(),
        ports: restartedPorts(worktree, caseDir, leftover, runs),
      });
      expect(outcome.status).toBe("succeeded");
      expect(outcome.resumeMessage).toMatch(new RegExp(`^Resumed case ${caseId} at Reproduce \\(stage 3 of 7\\)`));

      const succeeded = (await journal2.list({ status: "succeeded" })).filter((r) => r.taskId === `${WS}/${caseId}/reproduce`);
      expect(succeeded.map((r) => r.stepId).sort((a, b) => a.localeCompare(b))).toEqual(["test-run-1", "test-run-2", "test-run-3"]);
    } finally {
      journal2.close();
    }

    expect(runs).toEqual([1, 2, 3]);
    expect(leftover.removed).toEqual(["c-dead"]);
    expect(existsSync(sourceRootLeasePath(worktree))).toBe(false);
    const effects = readEffects(paths.replayGithub(WS));
    expect(duplicateEffects(effects)).toEqual([]);
    expect(effects.map((e) => e.kind).sort((a, b) => a.localeCompare(b))).toEqual(["comment", "label", "merge", "pr", "pr-body", "push"]);
    const lines = logLines();
    expect(lines.some((l) => l.event === "step.takeover" && l.stage === "reproduce" && l.step === "test-run-1")).toBe(true);
    const recovered = lines.find((l) => l.event === "sandbox.recovered");
    expect(recovered?.detail).toBe(`cleared: cleared the stale lease of dead process ${dead}; removed container(s) c-dead`);
  });

  it("never clears a lease whose owner is alive: the case fails, the lease and containers stay", async () => {
    const { worktree, caseDir } = await killMidReproduce(process.pid);
    const docker = fakeDocker({ "c-live": worktree });
    const runs: number[] = [];
    const journal2 = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
    try {
      const payload = caseFromFixture(WS, REPO, fixture(), new Date());
      const outcome = await runCase(payload, {
        paths, journal: journal2, github: github(), log: new NightLog(paths, WS), fixture: fixture(),
        ports: restartedPorts(worktree, caseDir, docker, runs),
      });
      expect(outcome.status).toBe("failed");
    } finally {
      journal2.close();
    }
    expect(runs).toEqual([]);
    expect(docker.calls).toEqual([]);
    expect(existsSync(sourceRootLeasePath(worktree))).toBe(true);
    const refused = logLines().find((l) => l.event === "sandbox.recovery_refused");
    expect(refused?.detail).toMatch(new RegExp(`its owner, process ${process.pid}, is alive`));
  });
});

describe("recoverStaleSandbox", () => {
  function setup(): { worktree: string; caseDir: string } {
    const worktree = path.join(paths.root, "work", WS, "aaaaaaaaaaaa");
    const caseDir = paths.caseDir(WS, "aaaaaaaaaaaa");
    mkdirSync(worktree, { recursive: true });
    return { worktree, caseDir };
  }

  it("does nothing when there is no lease", async () => {
    const { worktree, caseDir } = setup();
    const docker = fakeDocker({ "c-1": worktree });
    expect(await recoverStaleSandbox({ worktree, caseDir, docker: docker.run })).toMatchObject({ status: "no_lease", removedContainers: [] });
    expect(docker.calls).toEqual([]);
  });

  it.each([
    ["no owner record", (caseDir: string, worktree: string, pid: number) => void [caseDir, worktree, pid], /proves process \d+ ran on this host/],
    ["another host", (caseDir: string, worktree: string, pid: number) => recordSandboxOwner(caseDir, worktree, { hostId: `not-${hostId()}`, pid, processStartedAtMs: STARTED_AT }), /recorded on host not-/],
    ["another process", (caseDir: string, worktree: string, pid: number) => recordSandboxOwner(caseDir, worktree, { pid: pid + 1, processStartedAtMs: STARTED_AT }), /did not write it/],
    ["another process start", (caseDir: string, worktree: string, pid: number) => recordSandboxOwner(caseDir, worktree, { pid, processStartedAtMs: STARTED_AT + 60_000 }), /did not write it/],
  ])("refuses a dead owner's lease with %s, and changes nothing", async (_name, record, message) => {
    const { worktree, caseDir } = setup();
    const pid = deadPid();
    record(caseDir, worktree, pid);
    const lease = writeOmegaLease(worktree, pid);
    const docker = fakeDocker({ "c-1": worktree });
    await expect(recoverStaleSandbox({ worktree, caseDir, docker: docker.run })).rejects.toThrow(message);
    expect(existsSync(lease)).toBe(true);
    expect(docker.calls).toEqual([]);
  });

  it("refuses a lease file it can't read as Omega's, and without docker", async () => {
    const { worktree, caseDir } = setup();
    const pid = deadPid();
    recordSandboxOwner(caseDir, worktree, { pid, processStartedAtMs: STARTED_AT });
    const lease = writeOmegaLease(worktree, pid);
    await expect(recoverStaleSandbox({ worktree, caseDir })).rejects.toThrow(/no docker CLI/);
    writeFileSync(lease, "{not json");
    await expect(recoverStaleSandbox({ worktree, caseDir, docker: fakeDocker({}).run })).rejects.toBeInstanceOf(SandboxLeaseRefused);
    expect(existsSync(lease)).toBe(true);
  });

  it("treats the owner as alive when isAlive says so, even with a matching record", async () => {
    const { worktree, caseDir } = setup();
    recordSandboxOwner(caseDir, worktree, { pid: 4242, processStartedAtMs: STARTED_AT });
    writeOmegaLease(worktree, 4242);
    await expect(recoverStaleSandbox({ worktree, caseDir, docker: fakeDocker({}).run, isAlive: () => true })).rejects.toThrow(/is alive/);
  });
});
