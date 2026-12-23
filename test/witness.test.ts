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
import { readWitnessRun } from "../src/witness/journal.js";
import { MASK, WitnessJournalWriter } from "../src/witness/journal-writer.js";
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
    expect(p.app).toEqual(expect.arrayContaining(["--network-alias", "target-app", "--read-only", "-v", "/work/target:/app:ro"]));
    expect(p.browser).toEqual(expect.arrayContaining(["--network-alias", "browser", PLAYWRIGHT_IMAGE]));
    expect(PLAYWRIGHT_IMAGE).toBe("mcr.microsoft.com/playwright:v1.65.1-noble");
    expect(p.runner).toContain(PLAYWRIGHT_IMAGE);
    expect(p.runner.join(" ")).toContain("ws://browser:3000/");
    expect(p.runner.join(" ")).toContain("http://target-app:8080");
    expect(p.runner.join(" ")).toContain(`--workspace ${WS} --case ${CASE}`);
    expect(p.cleanup).toEqual([["rm", "-f", p.appName, p.browserName], ["network", "rm", p.network]]);
  });
});

/** A fake Playwright browser (with a CDP session) that records the order of calls. */
function fakeBrowser(over: { failStatus?: number; consoleError?: boolean; frames?: number; heading?: string } = {}) {
  const calls: string[] = [];
  const handlers: Record<string, ((arg: unknown) => void)[]> = {};
  let currentUrl = "about:blank";
  let onScreencast: ((p: { data: string; sessionId: number; metadata?: { timestamp?: number } }) => void) | undefined;
  const cdp = {
    on: (_event: string, fn: typeof onScreencast) => {
      onScreencast = fn;
    },
    send: async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "Page.startScreencast") {
        calls.push(`cdp ${method} ${String(params["format"])} q${String(params["quality"])} ${String(params["maxWidth"])}x${String(params["maxHeight"])} n${String(params["everyNthFrame"])}`);
        for (let i = 0; i < (over.frames ?? 10); i++) {
          onScreencast?.({ data: Buffer.from([0xff, 0xd8, i]).toString("base64"), sessionId: i, metadata: { timestamp: 1 + i * 0.05 } });
        }
      } else if (method !== "Page.screencastFrameAck") {
        calls.push(`cdp ${method}`);
      }
      return {};
    },
    detach: async () => undefined,
  };
  const locator = (name: string) => ({
    fill: async (v: string) => {
      calls.push(`fill ${name}=${v}`);
    },
    click: async () => {
      calls.push(`click ${name}`);
    },
    textContent: async () => over.heading ?? "Pet Max",
    boundingBox: async () => ({ x: 100, y: 200, width: 40, height: 20 }),
  });
  const page = {
    on: (event: string, fn: (arg: unknown) => void) => {
      (handlers[event] ??= []).push(fn);
    },
    url: () => currentUrl,
    title: async () => "PetClinic",
    locator: (selector: string) => locator(selector),
    getByRole: (_role: string, o: { name: string }) => locator(o.name),
    goto: async (url: string) => {
      currentUrl = url;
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
    newCDPSession: async () => cdp,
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

  it("streams frames with CDP Page.startScreencast before context.tracing, and saves a screenshot and trace.zip", async () => {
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
    const start = "cdp Page.startScreencast jpeg q60 1280x800 n2";
    expect(calls).toEqual([start, "tracing.start", "goto http://app:8080/owners", "screenshot add-pet.png", "cdp Page.stopScreencast", "tracing.stop add-pet-trace.zip", "context.close"]);
    expect(result).toMatchObject({ passed: true, label: "after", journey: "add-pet", screenshot: "after/add-pet.png", trace: "after/add-pet-trace.zip" });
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

  it("saves a picture after every journaled step, so a fast page change is never missing from the replay", async () => {
    const { browser } = fakeBrowser({ frames: 0 });
    const dir = evidence();
    const file = path.join(dir, "witness.jsonl");
    const journal = new WitnessJournalWriter(file, dir, { workspaceId: WS, caseId: CASE, label: "after", journey: "find-owner" });
    const seen: string[] = [];
    const result = await recordJourney({
      browser, journeyName: "find-owner", label: "after", evidenceDir: dir, baseUrl: "http://app:8080", journal, onFrame: (f) => seen.push(f),
      journey: async (_page, { w }) => {
        await w.goto("/owners/find");
        await w.click({ role: "button", name: "Find Owner" });
        await w.expectText({ role: "table", name: "Pets" }, "a dog", "a dog is shown");
      },
    });
    const kinds = readFileSync(file, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { kind: string }).kind);
    expect(kinds).toEqual(["run", "frame", "action", "frame", "action", "frame", "action"]);
    expect(seen).toHaveLength(3);
    expect(result).toMatchObject({ passed: false, frames: 3 });
    expect(existsSync(path.join(dir, seen[2]!))).toBe(true);
  });

  it("journals each step with a role + name target, its place on the page, and a masked secret", async () => {
    const { browser } = fakeBrowser();
    const dir = evidence();
    const journal = new WitnessJournalWriter(path.join(dir, "witness.jsonl"), dir, { workspaceId: WS, caseId: CASE, label: "after", journey: "find-owner" });
    const result = await recordJourney({
      browser, journeyName: "find-owner", label: "after", evidenceDir: dir, baseUrl: "http://app:8080", journal, onFrame: () => undefined,
      journey: async (_page, { w }) => {
        await w.goto("/owners/find");
        await w.fill({ role: "textbox", name: "Password" }, "hunter2");
        await w.fill({ role: "textbox", name: "Last name", selector: "input[name=lastName]" }, "Max");
        await w.click({ role: "button", name: "Find Owner" });
        await w.expectText({ role: "table", name: "Pets" }, "Max", "pet 'Max' is shown");
      },
    });
    expect(result.passed).toBe(true);
    const lines = readFileSync(path.join(dir, "witness.jsonl"), "utf8");
    expect(lines).not.toContain("hunter2");
    const run = readWitnessRun(path.join(dir, "witness.jsonl"), WS, CASE);
    expect(run.actions.map((a) => [a.action, a.target?.name, a.value, a.result])).toEqual([
      ["goto", undefined, undefined, "pass"],
      ["type", "Password", MASK, "pass"],
      ["type", "Last name", "Max", "pass"],
      ["click", "Find Owner", undefined, "pass"],
      ["assert", "Pets", undefined, "pass"],
    ]);
    expect(run.actions[3]).toMatchObject({ x: 120, y: 210, url: "http://app:8080/owners/find", title: "PetClinic" });
    expect(run.actions[4]?.note).toBe("pet 'Max' is shown");
    expect(run.frames.length).toBeGreaterThan(0);
  });

  it("journals a failed check as fail and fails the journey", async () => {
    const { browser } = fakeBrowser({ heading: "No owners found" });
    const dir = evidence();
    const journal = new WitnessJournalWriter(path.join(dir, "witness.jsonl"), dir, { workspaceId: WS, caseId: CASE, label: "before", journey: "find-owner" });
    const result = await recordJourney({
      browser, journeyName: "find-owner", label: "before", evidenceDir: dir, baseUrl: "http://app:8080", journal, onFrame: () => undefined,
      journey: async (_page, { w }) => {
        await w.expectText({ role: "table", name: "Pets" }, "Max", "pet 'Max' is shown");
      },
    });
    expect(result).toMatchObject({ passed: false, error: expect.stringContaining("pet 'Max' is shown") });
    expect(readWitnessRun(path.join(dir, "witness.jsonl"), WS, CASE).actions.map((a) => a.result)).toEqual(["fail"]);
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
