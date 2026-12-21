import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FAILING_OUTPUT_MAX_CHARS, FAILURE_BLOCK_FRAMES, FAILURE_BLOCK_LINES } from "../constants.js";
import { lastLines, parseFailingTests } from "./reproducer.js";

/**
 * The failing output the Detective and Tirion read (`failing-output.txt` in the case folder). It belongs to one
 * Reproduce attempt: its first line names the attempt (the Reproduce stage's journal epoch) and when it was written,
 * and a reader asking for another attempt gets nothing, never an older run's text. Only the useful part is kept:
 * the Surefire summary and the [ERROR] test failure blocks, capped at FAILING_OUTPUT_MAX_CHARS. Parsed line by line
 * with plain string checks (no regex on the log), so a hostile line can't make it backtrack.
 */

export const FAILING_OUTPUT_HEADER = "# nightcrawler failing-output";
export const NO_OUTPUT_FOR_ATTEMPT = "no output for this attempt";
const TRIMMED_MARK = "[... earlier lines trimmed]";
const FAILURE_MARKS = ["<<< FAILURE!", "<<< ERROR!"];
const SUMMARY_MARKS = ["Tests run:", "[ERROR] Failures:", "[ERROR] Errors:", "BUILD FAILURE"];

function isFrame(line: string): boolean {
  return line.trimStart().startsWith("at ");
}

/** A failure block's body: the lines after its header up to the next Maven line, with only the first stack frames. */
function blockBody(lines: readonly string[], from: number): { kept: string[]; next: number } {
  const kept: string[] = [];
  let frames = 0;
  let i = from;
  for (; i < lines.length && !(lines[i] ?? "").startsWith("["); i++) {
    const line = lines[i] ?? "";
    const frame = isFrame(line);
    frames += frame ? 1 : 0;
    if (line.trim() !== "" && kept.length < FAILURE_BLOCK_LINES && (!frame || frames <= FAILURE_BLOCK_FRAMES)) {
      kept.push(line);
    }
  }
  return { kept, next: i };
}

function isUseful(line: string): { keep: boolean; block: boolean } {
  const failure = FAILURE_MARKS.some((m) => line.includes(m)) || parseFailingTests(line).length > 0;
  return { keep: failure || SUMMARY_MARKS.some((m) => line.includes(m)), block: failure };
}

/** The last lines that fit in the cap (the Results section is at the end). */
function cap(lines: readonly string[]): string {
  const text = lines.join("\n");
  if (text.length <= FAILING_OUTPUT_MAX_CHARS) {
    return text;
  }
  const kept: string[] = [];
  let size = TRIMMED_MARK.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] ?? "").slice(0, FAILING_OUTPUT_MAX_CHARS - TRIMMED_MARK.length - 1);
    if (size + line.length + 1 > FAILING_OUTPUT_MAX_CHARS) {
      break;
    }
    kept.unshift(line);
    size += line.length + 1;
  }
  return [TRIMMED_MARK, ...kept].join("\n");
}

/**
 * The Surefire summary and the [ERROR] test failure blocks of a run's output. Output with no test result in it
 * (a build that never got to the tests) keeps its last lines instead.
 */
export function trimFailingOutput(output: string): string {
  const lines = output.split("\n");
  const kept: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const { keep, block } = isUseful(line);
    i++;
    if (!keep) {
      continue;
    }
    kept.push(line);
    if (block) {
      const body = blockBody(lines, i);
      kept.push(...body.kept);
      i = body.next;
    }
  }
  return cap(kept.length === 0 ? lastLines(output).split("\n") : kept);
}

function header(attempt: string, at: Date): string {
  return `${FAILING_OUTPUT_HEADER} attempt=${attempt} at=${at.toISOString()}`;
}

/** Write this attempt's failing output (temp file + rename, so a reader never sees half a file). */
export function writeFailingOutput(file: string, attempt: string, body: string, at: Date = new Date()): void {
  if (attempt.includes(" ") || attempt.includes("\n")) {
    throw new Error(`invalid attempt id for the failing output: ${JSON.stringify(attempt)}`);
  }
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${header(attempt, at)}\n${body}`, "utf8");
  renameSync(tmp, file);
}

/** No failing output for this attempt (it passed): an older attempt's file must not stay behind. */
export function removeFailingOutput(file: string): void {
  rmSync(file, { force: true });
}

/** The body of the file when its header names this attempt; undefined for another attempt's file, or none. */
export function readFailingOutput(file: string, attempt: string): string | undefined {
  if (!existsSync(file)) {
    return undefined;
  }
  const text = readFileSync(file, "utf8");
  const newline = text.indexOf("\n");
  const first = newline < 0 ? text : text.slice(0, newline);
  const prefix = `${FAILING_OUTPUT_HEADER} attempt=${attempt} at=`;
  return first.startsWith(prefix) ? text.slice(newline < 0 ? text.length : newline + 1) : undefined;
}
