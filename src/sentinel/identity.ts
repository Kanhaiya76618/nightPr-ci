import { checkTripwirePath } from "../guard/rules.js";
import type { Commit, ScreenInput, SentinelContext, SentinelFinding } from "./types.js";

/** Names of up to this many characters count as look-alikes at edit distance 1; longer ones at 2. */
const SHORT_NAME = 5;

/** Optimal-string-alignment edit distance (Damerau-Levenshtein with adjacent transpositions). */
export function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[] = new Array<number>(rows * cols).fill(0);
  const at = (i: number, j: number): number => d[i * cols + j] ?? 0;
  for (let i = 0; i < rows; i++) d[i * cols] = i;
  for (let j = 0; j < cols; j++) d[j] = j;
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, at(i - 2, j - 2) + 1);
      }
      d[i * cols + j] = best;
    }
  }
  return at(a.length, b.length);
}

/** Different, but close enough to pass for the same name (case-insensitive). */
export function isLookAlike(candidate: string, known: string): boolean {
  const a = candidate.toLowerCase();
  const b = known.toLowerCase();
  if (a === b) {
    return false;
  }
  const limit = Math.min(a.length, b.length) <= SHORT_NAME ? 1 : 2;
  return editDistance(a, b) <= limit;
}

/**
 * Commit identity: unverified signatures (when required), emails linked to no account, names or logins that
 * imitate a maintainer, and first-time authors. A look-alike that also touches a tripwire path is quarantined.
 */
export function checkIdentity(input: ScreenInput, ctx: SentinelContext): SentinelFinding[] {
  const touchesTripwire = input.files.some((f) => checkTripwirePath(f.path) !== undefined);
  return input.commits.flatMap((c) => commitFindings(c, ctx, touchesTripwire));
}

function commitFindings(c: Commit, ctx: SentinelContext, touchesTripwire: boolean): SentinelFinding[] {
  const base = { check: "identity" as const, commit: c.sha };
  const findings: SentinelFinding[] = [];
  if (ctx.requireSignedCommits && !c.verification.verified) {
    findings.push({ ...base, severity: "caution", detail: `commit ${c.sha.slice(0, 7)} not verified (${c.verification.reason})` });
  }
  const isMaintainer = c.authorLogin !== null && ctx.maintainers.some((m) => m.login.toLowerCase() === c.authorLogin?.toLowerCase());
  const imitates = isMaintainer ? undefined : imitatesMaintainer(c, ctx);
  if (imitates !== undefined) {
    const severity = touchesTripwire ? "quarantine" : "caution";
    const why = touchesTripwire ? " and touches a tripwire path" : "";
    findings.push({ ...base, severity, detail: `author looks like maintainer ${imitates} but is someone else${why}` });
  } else if (c.authorLogin === null) {
    findings.push({ ...base, severity: "caution", detail: "author email is not linked to any GitHub account" });
  }
  if (c.authorLogin !== null && !isMaintainer && !ctx.knownAuthors.includes(c.authorLogin)) {
    findings.push({ ...base, severity: "info", detail: `first commit by ${c.authorLogin} in this repository` });
  }
  return findings;
}

/** The maintainer login this commit's author imitates, if any. */
function imitatesMaintainer(c: Commit, ctx: SentinelContext): string | undefined {
  const match = ctx.maintainers.find((m) => {
    const loginClose = c.authorLogin !== null && isLookAlike(c.authorLogin, m.login);
    const name = m.name?.toLowerCase();
    const nameClose = name !== undefined && (c.authorName.toLowerCase() === name || isLookAlike(c.authorName, name));
    return loginClose || nameClose;
  });
  return match?.login;
}
