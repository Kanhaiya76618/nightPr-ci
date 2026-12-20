import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { WITNESS_MAX_FRAMES_PER_CASE } from "../constants.js";

/**
 * The Witness journal, written by the journey runner inside the Playwright container as the journey runs
 * (`evidence/<ws>/<caseId>/witness.jsonl`): one JSON line per run start, frame, dropped frame and action, each
 * carrying workspaceId and caseId. The API tails it for the live view and reads it for replay. Imports only Node
 * and our constants, because the runner runs from the mounted `dist/` without our node_modules.
 */
export type WitnessAct = "goto" | "click" | "type" | "assert" | "screenshot";

/** What an action acted on, as a person would name it: an ARIA role and an accessible name, never a raw selector. */
export interface WitnessTarget {
  readonly role: string;
  readonly name: string;
}

export interface WitnessActionInput {
  readonly ts: number;
  readonly url: string;
  readonly title?: string;
  readonly action: WitnessAct;
  readonly target?: WitnessTarget;
  readonly value?: string;
  readonly x?: number;
  readonly y?: number;
  readonly result: "pass" | "fail";
  readonly note?: string;
}

export interface WitnessIds {
  readonly workspaceId: string;
  readonly caseId: string;
  readonly label: "before" | "after";
  readonly journey: string;
}

/** A frame's path inside the case's evidence folder. */
export const WITNESS_FRAME_FILE = /^frames\/(before|after)\/[a-z0-9-]+\/\d+\.jpg$/;

export const MASK = "••••••";

const SECRET_FIELD = /pass(word|code|phrase)?|secret|token|api[\s_-]?key|credential|otp|\bpin\b|private|auth/i;
const SECRET_PREFIX = /^(gh[pousr]_|github_pat_|sk-|sk_live_|xox[abprs]-|AKIA|ASIA|AIza|glpat-|npm_|eyJ[\w-]+\.)/;
const MIN_RANDOM_LENGTH = 20;

/** Long, spaceless, letters and digits mixed: how keys and tokens look. */
function looksRandom(v: string): boolean {
  return v.length >= MIN_RANDOM_LENGTH && !/\s/.test(v) && /[a-z]/i.test(v) && /\d/.test(v);
}

/** Typed text as the journal keeps it: anything typed into a secret field, or that looks like a secret, is masked. */
export function maskTyped(value: string, fieldName = ""): string {
  const v = value.trim();
  const secret = SECRET_FIELD.test(fieldName) || SECRET_PREFIX.test(v) || /^bearer\s+\S/i.test(v) || v.includes("-----BEGIN") || looksRandom(v);
  return secret ? MASK : value;
}

/** Frames still kept in an existing journal (written by an earlier runner of the same case), oldest first. */
function keptFrames(file: string): string[] {
  if (!existsSync(file)) {
    return [];
  }
  const kept: string[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const r = parse(line);
    if (r?.["kind"] === "frame" && typeof r["file"] === "string") {
      kept.push(r["file"]);
    } else if (r?.["kind"] === "drop" && typeof r["file"] === "string") {
      const at = kept.indexOf(r["file"]);
      if (at >= 0) {
        kept.splice(at, 1);
      }
    }
  }
  return kept;
}

function parse(line: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(line) as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export class WitnessJournalWriter {
  private readonly frames: string[];
  private lastFrame: string | undefined;
  private step = 0;

  constructor(
    private readonly file: string,
    private readonly evidenceDir: string,
    private readonly ids: WitnessIds,
    private readonly maxFrames: number = WITNESS_MAX_FRAMES_PER_CASE,
  ) {
    this.frames = keptFrames(file);
  }

  /** A new run of this journey: readers show only the latest run (a rerun after a crash replaces the cut one). */
  start(viewport: { readonly width: number; readonly height: number }, ts: number = Date.now()): void {
    this.append({ kind: "run", ts, runId: randomUUID(), viewport });
  }

  /** A frame was saved; past the per-case cap the oldest frame (file and all) is dropped. */
  frame(file: string, ts: number): void {
    if (!WITNESS_FRAME_FILE.test(file)) {
      return;
    }
    this.append({ kind: "frame", ts, file });
    this.frames.push(file);
    this.lastFrame = file;
    while (this.frames.length > this.maxFrames) {
      const oldest = this.frames.shift();
      if (oldest !== undefined) {
        rmSync(path.join(this.evidenceDir, oldest), { force: true });
        this.append({ kind: "drop", ts, file: oldest });
      }
    }
  }

  action(a: WitnessActionInput): void {
    this.step += 1;
    const value = a.value === undefined ? {} : { value: maskTyped(a.value, a.target?.name) };
    this.append({ kind: "action", step: this.step, ...a, ...value, ...(this.lastFrame === undefined ? {} : { frame: this.lastFrame }) });
  }

  private append(record: Record<string, unknown>): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    appendFileSync(this.file, `${JSON.stringify({ ...record, ...this.ids })}\n`);
  }
}
