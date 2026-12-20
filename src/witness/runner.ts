import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  WITNESS_APP_READY_MS, WITNESS_FRAME_HEIGHT, WITNESS_FRAME_QUALITY, WITNESS_FRAME_WIDTH, WITNESS_JOURNEY_TIMEOUT_MS, WITNESS_MAX_FPS,
} from "../constants.js";

/**
 * The journey runner. It runs inside the Playwright container on the internal network (`node
 * /nc/witness/runner.js`), connects plain Playwright 1.65.1 to the Playwright server container, and records one
 * journey: `page.screencast` (video + JPEG frames, at most 5 per second) is started before `context.tracing`,
 * then a screenshot at the end and `trace.zip`. It prints one JSON line per frame and one with the result.
 * It imports nothing but Node, our constants and playwright-core, so it runs from the mounted `dist/`.
 */
export interface JourneyPage {
  on(event: "response" | "console", fn: (arg: never) => void): unknown;
  goto(url: string): Promise<unknown>;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<unknown>;
  readonly screencast: {
    start(options: {
      path: string;
      size: { width: number; height: number };
      quality: number;
      onFrame: (frame: { data: Buffer; timestamp: number }) => unknown;
    }): Promise<unknown>;
    stop(): Promise<unknown>;
  };
}

export interface JourneyBrowser {
  newContext(options: { viewport: { width: number; height: number } }): Promise<{
    newPage(): Promise<JourneyPage>;
    tracing: { start(o: { screenshots: boolean; snapshots: boolean }): Promise<unknown>; stop(o: { path: string }): Promise<unknown> };
    close(): Promise<unknown>;
  }>;
}

export type Journey = (page: JourneyPage, ctx: { baseUrl: string }) => Promise<void>;

export interface RecordResult {
  readonly journey: string;
  readonly label: "before" | "after";
  readonly passed: boolean;
  readonly error?: string;
  readonly screenshot: string;
  readonly video: string;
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
  /** A frame was written at `file` (relative to the evidence folder). */
  readonly onFrame: (file: string, timestampMs: number) => void;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function recordJourney(input: RecordInput): Promise<RecordResult> {
  const rel = (suffix: string): string => `${input.label}/${input.journeyName}${suffix}`;
  mkdirSync(path.join(input.evidenceDir, input.label), { recursive: true });
  const context = await input.browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  const problems = watchProblems(page);
  const keep = frameThrottle(WITNESS_MAX_FPS);
  const frameDir = path.join(input.evidenceDir, "frames", input.label, input.journeyName);
  let frames = 0;
  // The screencast starts before tracing, or its size can be ignored (docs/research.md §7.2).
  await page.screencast.start({
    path: path.join(input.evidenceDir, rel(".webm")),
    size: { width: WITNESS_FRAME_WIDTH, height: WITNESS_FRAME_HEIGHT },
    quality: WITNESS_FRAME_QUALITY,
    onFrame: ({ data, timestamp }) => {
      if (!keep(timestamp)) {
        return;
      }
      const file = `frames/${input.label}/${input.journeyName}/${Math.round(timestamp)}.jpg`;
      mkdirSync(frameDir, { recursive: true });
      writeFileSync(path.join(input.evidenceDir, file), data);
      frames++;
      input.onFrame(file, timestamp);
    },
  });
  await context.tracing.start({ screenshots: true, snapshots: true });
  let thrown: string | undefined;
  try {
    await input.journey(page, { baseUrl: input.baseUrl });
  } catch (error) {
    thrown = message(error);
  }
  await page.screenshot({ path: path.join(input.evidenceDir, rel(".png")) }).catch((e: unknown) => problems.push(`screenshot failed: ${message(e)}`));
  await page.screencast.stop();
  await context.tracing.stop({ path: path.join(input.evidenceDir, rel("-trace.zip")) });
  await context.close();
  const error = thrown ?? problems[0];
  return {
    journey: input.journeyName, label: input.label, passed: error === undefined, ...(error === undefined ? {} : { error }),
    screenshot: rel(".png"), video: rel(".webm"), trace: rel("-trace.zip"), frames,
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
      browser: browser as unknown as JourneyBrowser, journey: mod.default, journeyName: arg(argv, "name"), label,
      evidenceDir: arg(argv, "evidence"), baseUrl, onFrame: (file, ts) => emit({ type: "frame", file, ts }),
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
