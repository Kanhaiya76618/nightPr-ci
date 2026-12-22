import { TIRION_STDERR_LINES, TIRION_STDERR_MAX_CHARS } from "../constants.js";
import { scrub } from "../log/night-log.js";

/** Token shapes the log scrubber doesn't know. Each has one bounded or possessive-like run, so none backtracks. */
const TOKEN_SHAPES: readonly RegExp[] = [
  /\bsq[ap]_[A-Za-z0-9]{20,200}/g,
  /\bAIza[A-Za-z0-9_-]{30,60}/g,
  /\bAKIA[A-Z0-9]{16}\b/g,
  /\bxox[a-z]-[A-Za-z0-9-]{10,200}/g,
  /\beyJ[A-Za-z0-9_-]{8,2000}\.[A-Za-z0-9_-]{8,4000}\.[A-Za-z0-9_-]{8,2000}/g,
];
/** `api_key=…`, `password: …`: the label stays, the value goes. */
const LABELLED = /\b([A-Za-z0-9_-]{0,40}(?:token|key|secret|password))(\s?[=:]\s?)[^\s"',;]{6,}/gi;
const MASK = "[redacted]";
/** Longer lines are cut before any pattern runs. */
const MAX_LINE_CHARS = 2_000;

/** Known secret values and anything token-shaped or labelled as a secret, masked. */
export function maskTokens(text: string): string {
  const scrubbed = scrub(text.split("\n").map((l) => l.slice(0, MAX_LINE_CHARS)).join("\n"));
  return TOKEN_SHAPES.reduce((t, shape) => t.replace(shape, MASK), scrubbed).replace(LABELLED, `$1$2${MASK}`);
}

/** The last lines of a command's stderr for an error a person reads: `secrets` and anything token-shaped masked, then capped. */
export function maskedTail(stderr: string, secrets: readonly string[]): string {
  const known = secrets.filter((s) => s !== "").reduce((text, secret) => text.split(secret).join(MASK), stderr);
  const lines = known.split("\n").map((l) => l.trimEnd()).filter((l) => l !== "").slice(-TIRION_STDERR_LINES);
  return maskTokens(lines.join("\n")).slice(-TIRION_STDERR_MAX_CHARS);
}
