import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import type { CaseContext } from "../src/stages/context.js";
import { runStageEpoch } from "../src/stages/stage-epoch.js";
import { witnessPlan, PLAYWRIGHT_IMAGE } from "../src/witness/docker.js";
import { frameThrottle, recordJourney, type JourneyBrowser } from "../src/witness/runner.js";
import { BrowserSlots } from "../src/witness/slots.js";
import { listJourneys, runWitnessJourney, witnessStep, type DockerRun, type JourneyResult } from "../src/witness/witness.js";
import { readLog } from "./helpers.js";

const WS = "team-a";
const CASE = "0123456789ab";
const plan = () => witnessPlan({
  workspaceId: WS, caseId: CASE, label: "after", journey: "add-pet", appImage: "eclipse-temurin:17-jre",
  appCommand: ["java", "-jar", "/app/app.jar"], appDir: "/work/target", appPort: 8080,
  runnerDir: "/nc/dist", playwrightDir: "/nc/node_modules/playwright-core", journeysDir: "/nc/witness/journeys/pet", evidenceDir: "/ev",
});

describe("Witness containers", () => {
  it("puts the app and Chromium on an internal network with nothing published and nothing inherited", () => {
    const p = plan();
    expect(p.network).toBe(`nc-${WS}-${CASE}-after`);
    expect(p.createNetwork).toEqual(["network", "create", "--internal", p.network]);
    const all = [p.app, p.browser, p.runner];
    for (const args of all) {
      expect(args).toContain("--network");
      expect(args[args.indexOf("--network") + 1]).toBe(p.network);
      expect(args).not.toContain("-p");
      expect(args).not.toContain("--publish");
      expect(args.some((a) => a.startsWith("--publish") || a === "-P")).toBe(false);
      expect(args).toEqual(expect.arrayContaining(["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit"]));
      expect(args.filter((a) => a === "-e" || a.startsWith("--env"))).toEqual([]);
    }
    expect(p.app).toEqual(expect.arrayContaining(["--network-alias", "app", "--read-only", "-v", "/work/target:/app:ro"]));
    expect(p.browser).toEqual(expect.arrayContaining(["--network-alias", "browser", PLAYWRIGHT_IMAGE]));
    expect(PLAYWRIGHT_IMAGE).toBe("mcr.microsoft.com/playwright:v1.65.1-noble");
    expect(p.runner).toContain(PLAYWRIGHT_IMAGE);
    expect(p.runner.join(" ")).toContain("ws://browser:3000/");
    expect(p.runner.join(" ")).toContain("http://app:8080");
    expect(p.cleanup).toEqual([["rm", "-f", p.appName, p.browserName], ["network", "rm", p.network]]);
  });
});

/** A fake Playwright browser that records the order of calls. */
function fakeBrowser(over: { failStatus?: number; consoleError?: boolean; frames?: number } = {}) {
  const calls: string[] = [];
  const handlers: Record<string, ((arg: unknown) => void)[]> = {};
  const page = {
    on: (event: string, fn: (arg: unknown) => void) => {
      (handlers[event] ??= []).push(fn);
    },
    screencast: {
      start: async (o: { path: string; onFrame: (f: { data: Buffer; timestamp: number }) => void; size: unknown; quality: number }) => {
        calls.push(`screencast.start ${path.basename(o.path)} q${o.quality}`);
        for (let i = 0; i < (over.frames ?? 10); i++) {
          o.onFrame({ data: Buffer.from([0xff, 0xd8, i]), timestamp: 1_000 + i * 50 });
        }
        return {};
      },
      stop: async () => {
        calls.push("screencast.stop");
      },
    },
    goto: async (url: string) => {
      calls.push(`goto ${url}`);
      if (over.failStatus !== undefined) {
        handlers["response"]?.forEach((fn) => fn({ status: () => over.failStatus, url: () => url }));
      }
      if (over.consoleError === true) {
        handlers["console"]?.forEach((fn) => fn({ type: () => "error", text: () => "boom" }));
      }
    },
    screenshot: async (o: { path: string }) => {
      calls.push(`screenshot ${path.basename(o.path)}`);
      writeFileSync(o.path, "png");
    },
  };
  const context = {
    newPage: async () => page,
    tracing: {
      start: async () => {
        calls.push("tracing.start");
      },
      stop: async (o: { path: string }) => {
        calls.push(`tracing.stop ${path.basename(o.path)}`);
      },
    },
    close: async () => {
      calls.push("context.close");
    },
  };
  const browser = { newContext: async () => context } as unknown as JourneyBrowser;
  return { browser, calls };
}

describe("recording a journey (runs inside the Playwright container)", () => {
  const evidence = () => mkdtempSync(path.join(tmpdir(), "nc-ev-"));

  it("starts page.screencast before context.tracing, and saves a screenshot, the video and trace.zip", async () => {
    const { browser, calls } = fakeBrowser();
    const dir = evidence();
    const frames: string[] = [];
    const result = await recordJourney({
      browser, journeyName: "add-pet", label: "after", evidenceDir: dir, baseUrl: "http://app:8080",
      journey: async (page) => {
        await page.goto("http://app:8080/owners");
      },
      onFrame: (file) => frames.push(file),
    });
    expect(calls.indexOf("screencast.start add-pet.webm q60")).toBeLessThan(calls.indexOf("tracing.start"));
    expect(calls).toEqual(["screencast.start add-pet.webm q60", "tracing.start", "goto http://app:8080/owners", "screenshot add-pet.png", "screencast.stop", "tracing.stop add-pet-trace.zip", "context.close"]);
    expect(result).toMatchObject({ passed: true, label: "after", journey: "add-pet", screenshot: "after/add-pet.png", video: "after/add-pet.webm", trace: "after/add-pet-trace.zip" });
    // 10 frames 50 ms apart = 500 ms: at most 5 fps means 3 frames (t = 0, 200, 400).
    expect(frames).toHaveLength(3);
    expect(existsSync(path.join(dir, frames[0]!))).toBe(true);
    expect(frames[0]).toMatch(/^frames\/after\/add-pet\/\d+\.jpg$/);
  });

  it("fails a journey on a 5xx answer, a console error or a thrown assertion", async () => {
    const run = async (b: ReturnType<typeof fakeBrowser>, journey = async (page: { goto(u: string): Promise<unknown> }) => {
      await page.goto("http://app:8080/");
    }) => recordJourney({ browser: b.browser, journeyName: "j", label: "before", evidenceDir: evidence(), baseUrl: "http://app:8080", journey, onFrame: () => undefined });
    expect(await run(fakeBrowser({ failStatus: 500 }))).toMatchObject({ passed: false, error: expect.stringContaining("HTTP 500") });
    expect(await run(fakeBrowser({ consoleError: true }))).toMatchObject({ passed: false, error: expect.stringContaining("console error") });
    const thrown = fakeBrowser();
    expect(await run(thrown, async () => {
      throw new Error("expected owner George");
    })).toMatchObject({ passed: false, error: "expected owner George" });
    expect(thrown.calls).toContain("tracing.stop j-trace.zip");
  });

  it("throttles frames to at most 5 per second", () => {
    const keep = frameThrottle(5);
    expect([0, 100, 199, 200, 350, 400, 1_000].filter((t) => keep(t))).toEqual([0, 200, 400, 1_000]);
  });
});

function witnessConfig() {
  return { appImage: "eclipse-temurin:17-jre", appCommand: ["java", "-jar", "/app/app.jar"], appDir: "target", appPort: 8080 };
}

describe("running a journey from the host", () => {
  it("takes a browser slot, sets up, runs, logs frame URLs only, and always tears down", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "nc-witness-"));
    const paths = new Paths(root);
    const calls: string[][] = [];
    const docker: DockerRun = async (args) => {
      calls.push(args);
      if (args.includes("/nc/witness/runner.js")) {
        const ev = paths.evidence(WS, CASE);
        mkdirSync(path.join(ev, "frames/after/add-pet"), { recursive: true });
        writeFileSync(path.join(ev, "frames/after/add-pet/1000.jpg"), Buffer.from([0xff, 0xd8]));
        const result: JourneyResult = { journey: "add-pet", label: "after", passed: true, screenshot: "after/add-pet.png", video: "after/add-pet.webm", trace: "after/add-pet-trace.zip", frames: 1 };
        return { code: 0, stdout: `${JSON.stringify({ type: "frame", file: "frames/after/add-pet/1000.jpg", ts: 1000 })}\n${JSON.stringify({ type: "result", result })}\n`, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const slots = new BrowserSlots({ file: path.join(root, "slots.sqlite"), limit: 1 });
    const log = new NightLog(paths, WS);
    const result = await runWitnessJourney({ paths, log, docker, slots, workspaceId: WS, caseId: CASE, label: "after", worktree: "/work", journey: "add-pet",
      journeysDir: path.join(root, "journeys"), config: witnessConfig(), weight: 1, runnerDir: "/nc/dist", playwrightDir: "/nc/pw" });
    expect(result.passed).toBe(true);
    // Leftovers of a crashed run are removed first, so a rerun starts clean; then set up, run, tear down.
    expect(calls.map((c) => c.slice(0, 2).join(" "))).toEqual(["rm -f", "network rm", "network create", "run -d", "run -d", "run --rm", "rm -f", "network rm"]);
    expect(calls[2]).toContain("--internal");
    const frameLines = readLog(paths, WS).filter((l) => l.event === "witness.frame");
    expect(frameLines).toHaveLength(1);
    expect(frameLines[0]?.detail).toBe(`/api/ws/${WS}/cases/${CASE}/frames/after/add-pet/1000.jpg`);
    expect(readFileSync(paths.runLog(WS, frameLines[0]!.night), "utf8")).not.toContain("/9j/");
    expect(slots.held()).toEqual([]);
    slots.close();
  });

  it("tears down and fails the journey when the runner fails, and still releases the slot", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "nc-witness-"));
    const paths = new Paths(root);
    const calls: string[][] = [];
    const docker: DockerRun = async (args) => {
      calls.push(args);
      return args.includes("/nc/witness/runner.js") ? { code: 1, stdout: "", stderr: "app never answered" } : { code: 0, stdout: "", stderr: "" };
    };
    const slots = new BrowserSlots({ file: path.join(root, "slots.sqlite"), limit: 1 });
    const result = await runWitnessJourney({ paths, log: new NightLog(paths, WS), docker, slots, workspaceId: WS, caseId: CASE, label: "before", worktree: "/w", journey: "j",
      journeysDir: root, config: witnessConfig(), weight: 1, runnerDir: "/nc/dist", playwrightDir: "/nc/pw" });
    expect(result).toMatchObject({ passed: false, error: expect.stringContaining("app never answered") });
    expect(calls.map((c) => c.slice(0, 2).join(" "))).toEqual(expect.arrayContaining(["rm -f", "network rm"]));
    expect(slots.held()).toEqual([]);
    slots.close();
  });

  it("lists the repo's journeys from witness/journeys/<repo>/", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nc-journeys-"));
    writeFileSync(path.join(dir, "add-pet.ts"), "export default async () => {};\n");
    writeFileSync(path.join(dir, "find-owner.ts"), "export default async () => {};\n");
    writeFileSync(path.join(dir, "README.md"), "x");
    expect(listJourneys(dir)).toEqual(["add-pet", "find-owner"]);
    expect(listJourneys(path.join(dir, "none"))).toEqual([]);
  });
});

describe("each journey run is a journaled activity", () => {
  it("a crash mid-journey reruns it with the same evidence paths; a finished run is never repeated", async () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-wj-")));
    const journals: SqliteOmegaDurableTaskJournalStore[] = [];
    const ctx = async (resumed: boolean) => {
      const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
      journals.push(journal);
      return { payload: { caseId: CASE, workspaceId: WS, repo: "pet", kind: "test_failure", title: "t", night: "2026-12-19" }, journal, log: new NightLog(paths, WS), resumed } as unknown as CaseContext;
    };
    const runs: JourneyResult[] = [];
    const result = (): JourneyResult => ({ journey: "add-pet", label: "after", passed: true, screenshot: "after/add-pet.png", video: "after/add-pet.webm", trace: "after/add-pet-trace.zip", frames: 3 });
    const c1 = await ctx(false);
    let started!: () => void;
    const begun = new Promise<void>((r) => { started = r; });
    void runStageEpoch(c1, "verify", [witnessStep(async () => {
      runs.push(result());
      started();
      return new Promise<JourneyResult>(() => undefined);
    }, "after", "f".repeat(40), "add-pet")], { taskSuffix: "witness", epochId: "witness" });
    await begun;
    const c2 = await ctx(true);
    const again = await runStageEpoch(c2, "verify", [witnessStep(async () => {
      runs.push(result());
      return result();
    }, "after", "f".repeat(40), "add-pet")], { taskSuffix: "witness", epochId: "witness" });
    const third = await runStageEpoch(c2, "verify", [witnessStep(async () => {
      runs.push(result());
      return result();
    }, "after", "f".repeat(40), "add-pet")], { taskSuffix: "witness", epochId: "witness" });
    journals.forEach((j) => j.close());
    expect(runs).toHaveLength(2);
    expect(runs[0]).toEqual(runs[1]);
    expect(Object.values(again.results)[0]).toMatchObject({ passed: true, screenshot: "after/add-pet.png" });
    expect(third.replayed).toBeGreaterThan(0);
  });
});
