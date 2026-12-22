import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runApi } from "../src/api/server.js";
import { writeRunNow } from "../src/control/requests.js";
import { HOST_LOG_WS, packageRoot, Paths } from "../src/paths.js";
import { pidAlive } from "../src/supervisor/host-lock.js";
import { duplicateEffects, readEffects } from "../src/tools/replay-github.js";
import { readLog, waitFor } from "./helpers.js";

const WS = "petclinic-team";
const RUN_SRC = fileURLToPath(new URL("./fixtures/run-src.mjs", import.meta.url));
const CREW_WITH_PROGRAMS = fileURLToPath(new URL("./fixtures/crew-with-programs.mjs", import.meta.url));
const crews: ChildProcess[] = [];
const strays: number[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  // Whatever a failing test left behind: each crew is its own process group.
  for (const pid of [...crews.splice(0).map((c) => -(c.pid ?? 0)), ...strays.splice(0)].filter((p) => p !== 0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
});

function launch(paths: Paths, args: string[], env: Record<string, string> = {}): ChildProcess {
  mkdirSync(paths.state, { recursive: true });
  const out = openSync(path.join(paths.root, "crew.log"), "a");
  const crew = spawn(process.execPath, ["--import", RUN_SRC, ...args], { detached: true, stdio: ["ignore", out, out], env: { ...process.env, ...env } });
  crews.push(crew);
  return crew;
}

const startCrew = (paths: Paths, port: number, latencyMs: number): ChildProcess => launch(paths, [
  path.join(packageRoot(), "src/index.ts"), "start", "--root", paths.root, "--config", path.join(packageRoot(), "nightcrawler.yml"),
  "--workers", "2", "--api-port", String(port),
], { NC_REPLAY_GITHUB_LATENCY_MS: String(latencyMs) });

const freshPaths = (): Paths => new Paths(mkdtempSync(path.join(tmpdir(), "nc-killed-")));
const host = (paths: Paths) => readLog(paths, HOST_LOG_WS);
const childPids = (paths: Paths): number[] => host(paths).filter((l) => l.event === "child.started").map((l) => Number(l.detail.split(" pid ")[1]));

function listenOn(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
const close = (server: Server): Promise<void> => new Promise((resolve) => server.close(() => resolve()));

/** A port of our own, never 8787: free now, given back at once. */
async function freePort(): Promise<number> {
  const server = await listenOn(0);
  const address = server.address();
  await close(server);
  return typeof address === "object" && address !== null ? address.port : 0;
}

const insidePr = (paths: Paths) => (): boolean => readLog(paths, WS).some((l) => l.event === "github.effect" && l.step === "open-draft-pr");

describe("SIGKILL of only the supervisor", () => {
  it("takes every child down and frees the port; a new start resumes the case with no duplicate", async () => {
    const paths = freshPaths();
    const port = await freePort();
    writeRunNow(paths, WS, "petclinic-night");
    // The PR call stays in flight far longer than the kill: a child that finished its step first would show it.
    const first = startCrew(paths, port, 6_000);
    await waitFor(insidePr(paths), 60_000);
    await waitFor(() => host(paths).some((l) => l.event === "api.listening"));
    const pids = childPids(paths);
    expect(pids).toHaveLength(4);
    expect(pids.every(pidAlive)).toBe(true);

    process.kill(first.pid ?? 0, "SIGKILL");
    await waitFor(() => !pids.some(pidAlive), 5_000);
    await close(await listenOn(port));
    expect(readLog(paths, WS).some((l) => l.event === "step.finished" && l.step === "open-draft-pr")).toBe(false);
    const atKill = readEffects(paths.replayGithub(WS)).length;

    startCrew(paths, port, 0);
    await waitFor(() => readLog(paths, WS).some((l) => l.event === "case.completed"), 60_000);
    expect(readLog(paths, WS).some((l) => l.event === "case.resumed")).toBe(true);
    const effects = readEffects(paths.replayGithub(WS));
    expect(effects.length).toBeGreaterThan(atKill);
    expect(duplicateEffects(effects)).toEqual([]);
    expect(effects.filter((e) => e.kind === "pr")).toHaveLength(1);
    expect(host(paths).some((l) => l.event === "api.port_taken")).toBe(false);
  }, 150_000);

  it("stops the programs a worker started: a sandboxed program, that program's own child, and its containers", async () => {
    const paths = freshPaths();
    const calls = path.join(paths.root, "docker-calls");
    const docker = path.join(paths.root, "docker");
    writeFileSync(docker, `#!/bin/sh\necho "$$ $*" >> '${calls}'\ncase "$1" in run) exec sleep 60 ;; ps) echo c0ffee ;; esac\n`);
    chmodSync(docker, 0o755);
    const crew = launch(paths, [CREW_WITH_PROGRAMS, "start", paths.root], { NC_DOCKER_PATH: docker });
    const read = (): string => (existsSync(calls) ? readFileSync(calls, "utf8") : "");
    await waitFor(() => existsSync(path.join(paths.root, "programs.json")) && read().includes(" run "), 60_000);
    const run = read().split("\n")[0] ?? "";
    const programs = [...(JSON.parse(readFileSync(path.join(paths.root, "programs.json"), "utf8")) as number[]), Number(run.split(" ")[0])];
    strays.push(...programs);
    expect(programs.every(pidAlive)).toBe(true);

    process.kill(crew.pid ?? 0, "SIGKILL");
    await waitFor(() => ![...childPids(paths), ...programs].some(pidAlive), 5_000);
    // The CLI is gone, but a container outlives it: this worker's own containers, found by its label, are removed.
    await waitFor(() => read().includes("rm -f -v c0ffee"), 5_000);
    const label = /--label (\S+)/.exec(run)?.[1] ?? "none";
    expect(label).toMatch(/^nightcrawler\.owner=/);
    expect(read()).toContain(`ps -aq --filter label=${label}`);
  }, 90_000);
});

describe("a normal stop", () => {
  it("still lets a worker finish the step it is in", async () => {
    const paths = freshPaths();
    writeRunNow(paths, WS, "petclinic-night");
    const crew = startCrew(paths, 0, 1_500);
    const exited = new Promise<number | null>((resolve) => crew.once("exit", resolve));
    await waitFor(insidePr(paths), 60_000);
    writeFileSync(paths.stopFile, "stop\n");
    expect(await exited).toBe(0);
    expect(readLog(paths, WS).some((l) => l.event === "step.finished" && l.step === "open-draft-pr")).toBe(true);
    expect(host(paths).some((l) => l.event === "child.supervisor_gone")).toBe(false);
    expect(childPids(paths).some(pidAlive)).toBe(false);
  }, 90_000);
});

describe("the API's port is taken", () => {
  it("says so once, in plain words with what to do, and starts by itself when the port is free", async () => {
    const said: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((text) => said.push(String(text)) > 0);
    const paths = freshPaths();
    const other = await listenOn(0);
    const address = other.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const running = runApi(paths, port, 20);
    await waitFor(() => said.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`port ${port} is already in use`);
    expect(said[0]).toContain("--api-port");
    expect(said[0]).not.toContain("EADDRINUSE");
    expect(host(paths).filter((l) => l.event === "api.port_taken")).toHaveLength(1);
    await close(other);
    await waitFor(() => host(paths).some((l) => l.event === "api.listening"));
    process.emit("SIGTERM");
    await running;
  });
});
