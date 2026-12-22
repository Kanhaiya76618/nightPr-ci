import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { BROWSER_SLOT_LEASE_MS, WITNESS_APP_READY_MS, WITNESS_JOURNEY_TIMEOUT_MS } from "../constants.js";
import type { NightLog } from "../log/night-log.js";
import type { Paths } from "../paths.js";
import type { WitnessConfig as ConfigWitness } from "../schemas/config.js";
import type { StageStep } from "../stages/stage-epoch.js";
import { ownerLabelArgs } from "../supervisor/programs.js";
import { witnessPlan } from "./docker.js";
import type { BrowserSlots } from "./slots.js";

/**
 * The Witness from the host: take a browser slot, set up the internal network with the app and the Playwright
 * server, run one journey in the runner container, log each frame's URL (never its bytes), and always tear
 * everything down. Leftovers of a crashed run are removed first, so a rerun writes the same evidence paths.
 */
export type DockerRun = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export const JourneyResultSchema = z.object({
  journey: z.string(),
  label: z.enum(["before", "after"]),
  passed: z.boolean(),
  error: z.string().optional(),
  screenshot: z.string(),
  /** Older runs recorded a video; CDP screencast runs keep frames and the trace instead. */
  video: z.string().optional(),
  trace: z.string(),
  frames: z.number().int().min(0),
});
export type JourneyResult = z.infer<typeof JourneyResultSchema>;

export type WitnessConfig = Pick<ConfigWitness, "appImage" | "appCommand" | "appDir" | "appPort">;

/** Journey names in `witness/journeys/<repo>/` (one `.ts` file each). */
export function listJourneys(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir).filter((f) => /^[a-z0-9-]+\.ts$/.test(f)).map((f) => f.slice(0, -3)).sort((a, b) => a.localeCompare(b));
}

export interface WitnessRunInput {
  readonly paths: Paths;
  readonly log: NightLog;
  readonly docker: DockerRun;
  readonly slots: BrowserSlots;
  readonly workspaceId: string;
  readonly weight: number;
  readonly caseId: string;
  readonly label: "before" | "after";
  /** The worktree whose built app runs (the base commit for `before`, the fix for `after`). */
  readonly worktree: string;
  readonly journey: string;
  readonly journeysDir: string;
  readonly config: WitnessConfig;
  /** Our `dist/` and `node_modules/playwright-core`, mounted read-only into the runner. */
  readonly runnerDir: string;
  readonly playwrightDir: string;
}

const FRAME_FILE = /^frames\/(before|after)\/[a-z0-9-]+\/\d+\.jpg$/;

export async function runWitnessJourney(input: WitnessRunInput): Promise<JourneyResult> {
  const evidence = input.paths.evidence(input.workspaceId, input.caseId);
  const plan = witnessPlan({
    workspaceId: input.workspaceId, caseId: input.caseId, label: input.label, journey: input.journey,
    appImage: input.config.appImage, appCommand: input.config.appCommand, appDir: path.join(input.worktree, input.config.appDir),
    appPort: input.config.appPort, runnerDir: input.runnerDir, playwrightDir: input.playwrightDir, journeysDir: input.journeysDir, evidenceDir: evidence,
  });
  const slotId = `${input.workspaceId}/${input.caseId}/${input.label}/${input.journey}`;
  const release = await input.slots.acquire({ id: slotId, workspaceId: input.workspaceId, weight: input.weight });
  const renew = setInterval(() => input.slots.renew(slotId), BROWSER_SLOT_LEASE_MS / 3);
  const cleanup = async (): Promise<void> => {
    for (const args of plan.cleanup) {
      await input.docker(args).catch(() => undefined);
    }
  };
  try {
    await cleanup();
    for (const args of [plan.createNetwork, plan.app, plan.browser]) {
      const r = await input.docker(args);
      if (r.code !== 0) {
        return failed(input, `docker ${args.slice(0, 2).join(" ")} failed: ${r.stderr.trim().slice(-500)}`);
      }
    }
    input.log.narrate({
      caseId: input.caseId, agent: "Witness", stage: "verify",
      what: `Chromium runs journey ${input.journey} on the ${input.label === "before" ? "base commit" : "fix"}`,
      why: "the app must work in a real browser, not only in unit tests", source: { type: "file", ref: `witness/journeys/${input.journey}.ts` },
    });
    const run = await input.docker(plan.runner);
    return readRunner(input, run);
  } finally {
    clearInterval(renew);
    await cleanup();
    release();
  }
}

function failed(input: WitnessRunInput, error: string): JourneyResult {
  const rel = (suffix: string): string => `${input.label}/${input.journey}${suffix}`;
  return { journey: input.journey, label: input.label, passed: false, error, screenshot: rel(".png"), video: rel(".webm"), trace: rel("-trace.zip"), frames: 0 };
}

const RunnerLineSchema = z.union([
  z.object({ type: z.literal("frame"), file: z.string(), ts: z.number() }),
  z.object({ type: z.literal("result"), result: JourneyResultSchema }),
]);

/** Frames become log lines carrying their URL only; the last result line is the journey's result. */
function readRunner(input: WitnessRunInput, run: { code: number; stdout: string; stderr: string }): JourneyResult {
  let result: JourneyResult | undefined;
  for (const line of run.stdout.split("\n")) {
    const parsed = line.trim() === "" ? undefined : RunnerLineSchema.safeParse(safeJson(line));
    if (parsed?.success !== true) {
      continue;
    }
    if (parsed.data.type === "frame" && FRAME_FILE.test(parsed.data.file)) {
      input.log.write({
        caseId: input.caseId, agent: "Witness", stage: "verify", step: `witness-${input.label}-${input.journey}`, event: "witness.frame",
        detail: `/api/ws/${input.workspaceId}/cases/${input.caseId}/${parsed.data.file}`,
      });
    } else if (parsed.data.type === "result") {
      result = parsed.data.result;
    }
  }
  if (result === undefined) {
    return failed(input, `the journey runner stopped (exit ${run.code}): ${run.stderr.trim().slice(-500) || "no result"}`);
  }
  input.log.narrate({
    caseId: input.caseId, agent: "Witness", stage: "verify",
    what: `Journey ${input.journey} ${result.passed ? "passed" : "failed"} on the ${input.label === "before" ? "base commit" : "fix"}`,
    why: result.error ?? `${result.frames} frame(s) recorded`, source: { type: "file", ref: `evidence/${result.screenshot}` },
  });
  return result;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** One journey run as a journaled activity: finished runs replay; a run cut by a crash simply runs again. */
export function witnessStep(run: () => Promise<JourneyResult>, label: "before" | "after", commit: string, journey: string): StageStep {
  return {
    id: `witness-${label}-${journey}`,
    kind: "activity",
    run: async () => ({ ...(await run()), commit }),
  };
}

/**
 * The docker CLI at an absolute path (resolved once, never from PATH), no shell; the runner's output is the
 * result channel, so a non-zero exit is data.
 */
export const dockerRunner = (binary: string): DockerRun => (args) => new Promise((resolve) => {
  const labelled = args[0] === "run" ? ["run", ...ownerLabelArgs(), ...args.slice(1)] : args;
  execFile(binary, labelled, { timeout: WITNESS_APP_READY_MS + WITNESS_JOURNEY_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
    resolve({ code: exitCodeOf(error), stdout: String(stdout), stderr: String(stderr) });
  });
});

function exitCodeOf(error: Error | null): number {
  if (error === null) {
    return 0;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "number" ? code : 1;
}
