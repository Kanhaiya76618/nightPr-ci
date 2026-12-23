import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  WITNESS_APP_READY_MS, WITNESS_FRAME_QUALITY, WITNESS_JOURNEY_TIMEOUT_MS, WITNESS_MAX_FPS,
  WITNESS_SCREENCAST_EVERY_NTH_FRAME, WITNESS_SCREENCAST_MAX_HEIGHT, WITNESS_SCREENCAST_MAX_WIDTH, WITNESS_VIEWPORT,
} from "../constants.js";
import { WitnessJournalWriter, type WitnessActionInput, type WitnessTarget } from "./journal-writer.js";

/**
 * The journey runner. It runs inside the Playwright container on the internal network (`node
 * /nc/witness/runner.js`), connects plain Playwright 1.65.1 to the Playwright server container, and records one
 * journey: frames stream from CDP `Page.startScreencast` (JPEG, at most 5 kept per second) started before
 * `context.tracing`, every step goes to the Witness journal with a role + name target, then a screenshot and
 * `trace.zip`. It prints one JSON line per frame and one with the result. It imports nothing but Node, our
 * constants, the journal writer and playwright-core, so it runs from the mounted `dist/`.
 */
export interface JourneyLocator {
  fill(value: string): Promise<unknown>;
  click(): Promise<unknown>;
  textContent(): Promise<string | null>;
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
}

export interface JourneyPage {
  on(event: "response" | "console", fn: (arg: never) => void): unknown;
  goto(url: string): Promise<unknown>;
  url(): string;
  title(): Promise<string>;
  locator(selector: string): JourneyLocator;
  getByRole(role: string, options: { name: string }): JourneyLocator;
  screenshot(options: { path: string; fullPage?: boolean; type?: "jpeg"; quality?: number }): Promise<unknown>;
}

interface ScreencastFrame {
  readonly data: string;
  readonly sessionId: number;
  readonly metadata?: { readonly timestamp?: number };
}

export interface CdpSession {
  on(event: "Page.screencastFrame", fn: (frame: ScreencastFrame) => void): unknown;
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach(): Promise<unknown>;
}

export interface JourneyBrowser {
  newContext(options: { viewport: { width: number; height: number } }): Promise<{
    newPage(): Promise<JourneyPage>;
    newCDPSession(page: JourneyPage): Promise<CdpSession>;
    tracing: { start(o: { screenshots: boolean; snapshots: boolean }): Promise<unknown>; stop(o: { path: string }): Promise<unknown> };
    close(): Promise<unknown>;
  }>;
}

/** What a step acts on: a role and an accessible name (journaled); a selector only helps find it. */
export interface StepTarget extends WitnessTarget {
  readonly selector?: string;
}

/** The journaled steps a journey uses, so every action lands in the Witness journal in plain terms. */
export interface JourneySteps {
  goto(pathOrUrl: string): Promise<void>;
  fill(target: StepTarget, value: string): Promise<void>;
  click(target: StepTarget): Promise<void>;
  expectText(target: StepTarget, text: string, note: string): Promise<void>;
}

export type Journey = (page: JourneyPage, ctx: { baseUrl: string; w: JourneySteps }) => Promise<void>;

export interface RecordResult {
  readonly journey: string;
  readonly label: "before" | "after";
  readonly passed: boolean;
  readonly error?: string;
  readonly screenshot: string;
  readonly trace: string;
  readonly frames: number;
}

/** Keep a frame only if at least 1/maxFps seconds passed since the last kept one. */
export function frameThrottle(maxFps: number): (timestampMs: number) => boolean {
  const gap = 1_000 / maxFps;
  let last = Number.NEGATIVE_INFINITY;
  return (t) => {
    if (t - last < gap) {
      return false;
    }
    last = t;
    return true;
  };
}

export interface RecordInput {
  readonly browser: JourneyBrowser;
  readonly journey: Journey;
  readonly journeyName: string;
  readonly label: "before" | "after";
  readonly evidenceDir: string;
  readonly baseUrl: string;
  /** Where frames and actions are journaled (with workspaceId and caseId). */
  readonly journal?: WitnessJournalWriter;
  /** A frame was written at `file` (relative to the evidence folder). */
  readonly onFrame: (file: string, timestampMs: number) => void;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * The journaled steps over one page. A failed step is journaled `fail` and thrown, so the journey fails. `snap` saves a
 * picture after each step, before it is journaled: the screencast's frame limit can miss the page a fast step ends on.
 */
export function journeySteps(page: JourneyPage, baseUrl: string, journal: WitnessJournalWriter | undefined, snap: () => Promise<void>): JourneySteps {
  const record = async (a: Omit<WitnessActionInput, "ts" | "url" | "title">): Promise<void> => {
    await snap();
    const title = await page.title().catch(() => undefined);
    journal?.action({ ts: Date.now(), url: page.url(), ...(title === undefined || title === "" ? {} : { title }), ...a });
  };
  const locate = (t: StepTarget): JourneyLocator => (t.selector === undefined ? page.getByRole(t.role, { name: t.name }) : page.locator(t.selector));
  const where = async (l: JourneyLocator): Promise<{ x?: number; y?: number }> => {
    const b = await l.boundingBox().catch(() => null);
    return b === null ? {} : { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
  };
  const target = (t: StepTarget): WitnessTarget => ({ role: t.role, name: t.name });
  const act = async (a: Omit<WitnessActionInput, "ts" | "url" | "title" | "result">, run: () => Promise<unknown>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      await record({ ...a, result: "fail", note: a.note ?? message(error) });
      throw error;
    }
    await record({ ...a, result: "pass" });
  };
  return {
    goto: (p) => act({ action: "goto" }, () => page.goto(new URL(p, baseUrl).href)),
    fill: async (t, value) => {
      const l = locate(t);
      await act({ action: "type", target: target(t), value, ...(await where(l)) }, () => l.fill(value));
    },
    click: async (t) => {
      const l = locate(t);
      await act({ action: "click", target: target(t), ...(await where(l)) }, () => l.click());
    },
    expectText: async (t, text, note) => {
      const l = locate(t);
      const pos = await where(l);
      await act({ action: "assert", target: target(t), note, ...pos }, async () => {
        const found = (await l.textContent()) ?? "";
        if (!found.includes(text)) {
          throw new Error(`check failed: ${note} (found "${found.trim().slice(0, 120)}")`);
        }
      });
    },
  };
}

interface FrameSaver {
  /** Keep one screencast frame (base64 JPEG). */
  readonly screencast: (ts: number, data: string) => void;
  /** Take a picture of the page now. */
  readonly snap: () => Promise<void>;
  readonly count: () => number;
}

/** Writes a journey's frames into the evidence folder and journals each one. */
function frameSaver(input: RecordInput, page: JourneyPage): FrameSaver {
  const dir = `frames/${input.label}/${input.journeyName}`;
  let frames = 0;
  const fileAt = (ts: number): string => {
    mkdirSync(path.join(input.evidenceDir, dir), { recursive: true });
    return `${dir}/${ts}.jpg`;
  };
  const saved = (file: string, ts: number): void => {
    frames++;
    input.journal?.frame(file, ts);
    input.onFrame(file, ts);
  };
  return {
    count: () => frames,
    screencast: (ts, data) => {
      const file = fileAt(ts);
      writeFileSync(path.join(input.evidenceDir, file), Buffer.from(data, "base64"));
      saved(file, ts);
    },
    snap: async () => {
      const ts = Date.now();
      const file = fileAt(ts);
      await page.screenshot({ path: path.join(input.evidenceDir, file), type: "jpeg", quality: WITNESS_FRAME_QUALITY }).then(
        () => saved(file, ts),
        // A missing picture is a gap in the replay, not a fault in the app: say so, and let the journey go on.
        (e: unknown) => void process.stderr.write(`step picture failed: ${message(e)}\n`),
      );
    },
  };
}

export async function recordJourney(input: RecordInput): Promise<RecordResult> {
  const rel = (suffix: string): string => `${input.label}/${input.journeyName}${suffix}`;
  mkdirSync(path.join(input.evidenceDir, input.label), { recursive: true });
  const context = await input.browser.newContext({ viewport: { ...WITNESS_VIEWPORT } });
  const page = await context.newPage();
  const problems = watchProblems(page);
  input.journal?.start(WITNESS_VIEWPORT);
  const cdp = await context.newCDPSession(page);
  const keep = frameThrottle(WITNESS_MAX_FPS);
  const shots = frameSaver(input, page);
  cdp.on("Page.screencastFrame", (f) => {
    void cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => undefined);
    const ts = Math.round((f.metadata?.timestamp ?? Date.now() / 1_000) * 1_000);
    if (keep(ts)) {
      shots.screencast(ts, f.data);
    }
  });
  // The screencast starts before tracing (docs/research.md §7.2).
  await cdp.send("Page.startScreencast", {
    format: "jpeg", quality: WITNESS_FRAME_QUALITY, maxWidth: WITNESS_SCREENCAST_MAX_WIDTH, maxHeight: WITNESS_SCREENCAST_MAX_HEIGHT,
    everyNthFrame: WITNESS_SCREENCAST_EVERY_NTH_FRAME,
  });
  await context.tracing.start({ screenshots: true, snapshots: true });
  let thrown: string | undefined;
  try {
    await input.journey(page, { baseUrl: input.baseUrl, w: journeySteps(page, input.baseUrl, input.journal, shots.snap) });
  } catch (error) {
    thrown = message(error);
  }
  await page.screenshot({ path: path.join(input.evidenceDir, rel(".png")) }).catch((e: unknown) => problems.push(`screenshot failed: ${message(e)}`));
  await cdp.send("Page.stopScreencast").catch(() => undefined);
  await cdp.detach().catch(() => undefined);
  await context.tracing.stop({ path: path.join(input.evidenceDir, rel("-trace.zip")) });
  await context.close();
  const error = thrown ?? problems[0];
  return {
    journey: input.journeyName, label: input.label, passed: error === undefined, ...(error === undefined ? {} : { error }),
    screenshot: rel(".png"), trace: rel("-trace.zip"), frames: shots.count(),
  };
}

/** A journey fails on any 5xx answer or console error: collect them as they happen. */
function watchProblems(page: JourneyPage): string[] {
  const problems: string[] = [];
  page.on("response", (r: { status(): number; url(): string }) => {
    if (r.status() >= 500) {
      problems.push(`HTTP ${r.status()} from ${r.url()}`);
    }
  });
  page.on("console", (m: { type(): string; text(): string }) => {
    if (m.type() === "error") {
      problems.push(`console error: ${m.text()}`);
    }
  });
  return problems;
}

/** Wait until the app answers 200 on its base URL (from inside the network). */
export async function waitForApp(baseUrl: string, timeoutMs = WITNESS_APP_READY_MS, fetchImpl: typeof fetch = fetch): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ok = await fetchImpl(baseUrl, { signal: AbortSignal.timeout(5_000) }).then((r) => r.ok, () => false);
    if (ok) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`the app did not answer 200 on ${baseUrl} within ${Math.round(timeoutMs / 1000)} s`);
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

function arg(argv: readonly string[], name: string): string {
  const at = argv.indexOf(`--${name}`);
  const value = at < 0 ? undefined : argv[at + 1];
  if (value === undefined) {
    throw new Error(`missing --${name}`);
  }
  return value;
}

const emit = (line: unknown): void => {
  process.stdout.write(`${JSON.stringify(line)}\n`);
};

async function main(argv: readonly string[]): Promise<void> {
  const baseUrl = arg(argv, "base-url");
  const label = arg(argv, "label") === "before" ? "before" : "after";
  const evidenceDir = arg(argv, "evidence");
  const journeyName = arg(argv, "name");
  const journal = new WitnessJournalWriter(path.join(evidenceDir, "witness.jsonl"), evidenceDir, {
    workspaceId: arg(argv, "workspace"), caseId: arg(argv, "case"), label, journey: journeyName,
  });
  await waitForApp(baseUrl);
  const { chromium } = await import("playwright-core");
  const browser = await chromium.connect(arg(argv, "browser"), { timeout: WITNESS_APP_READY_MS });
  try {
    const mod = (await import(pathToFileURL(arg(argv, "journey")).href)) as { default: Journey };
    const timer = setTimeout(() => {
      process.stderr.write("journey timed out\n");
      process.exit(1);
    }, WITNESS_JOURNEY_TIMEOUT_MS);
    const result = await recordJourney({
      browser: browser as unknown as JourneyBrowser, journey: mod.default, journeyName, label, evidenceDir, baseUrl, journal,
      onFrame: (file, ts) => emit({ type: "frame", file, ts }),
    });
    clearTimeout(timer);
    emit({ type: "result", result });
  } finally {
    await browser.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${message(error)}\n`);
    process.exitCode = 1;
  });
}
