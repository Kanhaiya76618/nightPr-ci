import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { HOST_LOG_WS, type Paths } from "../paths.js";

/** One JSONL line (SPEC §11). Narration lines add `what`, `why` and `source`. */
export interface LogLine {
  readonly ts: string;
  readonly ws: string;
  readonly night: string;
  readonly caseId: string | null;
  readonly agent: string;
  readonly stage: string | null;
  readonly step: string | null;
  readonly event: string;
  readonly detail: string;
  readonly costUsd: number;
  readonly idempotentSkip: boolean;
  readonly resumed: boolean;
  readonly what?: string;
  readonly why?: string;
  readonly source?: NarrationSource;
  /** The queue lease of the worker that wrote it (fencing). */
  readonly lease?: string;
}

export interface NarrationSource {
  readonly type: "pr" | "sonar" | "log" | "file" | "doc" | "lesson" | "osv";
  readonly ref: string;
  readonly url?: string;
  readonly excerpt?: string;
}

export interface LogEntry {
  readonly caseId?: string;
  readonly agent: string;
  readonly stage?: string;
  readonly step?: string;
  readonly event: string;
  readonly detail?: string;
  readonly costUsd?: number;
  readonly idempotentSkip?: boolean;
  readonly resumed?: boolean;
  /** The queue lease the writer holds (fencing: a state line from a stale lease is ignored). */
  readonly lease?: string;
}

export interface Narration {
  readonly caseId?: string;
  readonly agent: string;
  readonly stage?: string;
  readonly what: string;
  readonly why: string;
  readonly source?: NarrationSource;
  /** The queue lease of the worker that wrote it (fencing). */
  readonly lease?: string;
}

/**
 * The timestamped night log `runs/<ws>/<night>.jsonl`. Appends are synchronous so a `kill -9` never loses a
 * line that was already reported as written. Secrets are scrubbed from free text before it is written.
 */
export class NightLog {
  constructor(
    private readonly paths: Paths,
    readonly workspaceId: string,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  write(entry: LogEntry): LogLine {
    return this.append(this.line(entry));
  }

  narrate(narration: Narration): LogLine {
    const base = this.line({ ...narration, event: "narrate", detail: narration.what });
    return this.append({ ...base, what: scrub(narration.what), why: scrub(narration.why), ...sourceOf(narration) });
  }

  private line(entry: LogEntry): LogLine {
    const now = this.clock();
    return {
      ts: now.toISOString(),
      ws: this.workspaceId,
      night: nightOf(now),
      caseId: entry.caseId ?? null,
      agent: entry.agent,
      stage: entry.stage ?? null,
      step: entry.step ?? null,
      event: entry.event,
      detail: scrub(entry.detail ?? ""),
      costUsd: entry.costUsd ?? 0,
      idempotentSkip: entry.idempotentSkip ?? false,
      resumed: entry.resumed ?? false,
      ...(entry.lease === undefined ? {} : { lease: entry.lease }),
    };
  }

  private append(line: LogLine): LogLine {
    const file = this.paths.runLog(this.workspaceId, line.night);
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(line)}\n`, "utf8");
    return line;
  }
}

export function hostLog(paths: Paths): NightLog {
  return new NightLog(paths, HOST_LOG_WS);
}

/** A night runs from noon to noon (local time), so 02:00 belongs to the previous evening's night. */
export function nightOf(date: Date): string {
  const shifted = new Date(date.getTime() - 12 * 60 * 60 * 1000);
  const y = shifted.getFullYear();
  const m = String(shifted.getMonth() + 1).padStart(2, "0");
  const d = String(shifted.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /squ_[A-Za-z0-9]{20,}/g,
  /(Bearer\s+)[A-Za-z0-9._-]{16,}/gi,
];

/** Shortest secret value worth scrubbing (shorter ones would redact ordinary words). */
const MIN_SECRET_LENGTH = 8;
let secretValues: readonly string[] = [];

/** Every value loaded for a workspace secret is also scrubbed from log lines (set once at start-up). */
export function registerSecretValues(values: readonly string[]): void {
  secretValues = [...new Set(values.filter((v) => v.length >= MIN_SECRET_LENGTH))];
}

/** Replace token-shaped strings and known secret values with a marker. Secrets should never reach a log at all. */
export function scrub(text: string): string {
  const shaped = SECRET_PATTERNS.reduce((acc, pattern) => acc.replace(pattern, "[redacted]"), text);
  return secretValues.reduce((acc, value) => acc.split(value).join("[redacted]"), shaped);
}

function sourceOf(narration: Narration): { source?: NarrationSource } {
  if (narration.source === undefined) {
    return {};
  }
  const excerpt = narration.source.excerpt;
  return { source: { ...narration.source, ...(excerpt === undefined ? {} : { excerpt: scrub(excerpt) }) } };
}
