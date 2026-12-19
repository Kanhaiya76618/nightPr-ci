import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { GIT_TIMEOUT_MS, GITLEAKS_TIMEOUT_MS, OSV_TIMEOUT_MS } from "../constants.js";
import type { Coordinate, LeakFinding } from "./types.js";

const run = promisify(execFile);

export const OSV_QUERYBATCH_URL = "https://api.osv.dev/v1/querybatch";

const OsvBatchSchema = z.object({
  results: z.array(z.object({ vulns: z.array(z.object({ id: z.string() })).optional() })),
});

/** OSV querybatch (docs/research.md §7.3): ids per coordinate, in order. Throws on any failure (callers hold). */
export async function queryOsv(coords: readonly Coordinate[], fetchImpl: typeof fetch = fetch): Promise<string[][]> {
  const body = { queries: coords.map((c) => ({ package: { ecosystem: c.ecosystem, name: c.name }, version: c.version })) };
  const res = await fetchImpl(OSV_QUERYBATCH_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(OSV_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`OSV answered HTTP ${res.status}`);
  }
  const parsed = OsvBatchSchema.parse(await res.json());
  if (parsed.results.length !== coords.length) {
    throw new Error(`OSV returned ${parsed.results.length} results for ${coords.length} queries`);
  }
  return parsed.results.map((r) => (r.vulns ?? []).map((v) => v.id));
}

const GitleaksReportSchema = z.array(
  z.object({ File: z.string(), RuleID: z.string(), StartLine: z.number(), Commit: z.string().default("") }),
);

/**
 * Keep only file, rule, line and commit from a gitleaks JSON report. `Secret`, `Match` and every other field
 * are dropped here, before anything is logged or stored.
 */
export function parseGitleaksReport(json: string): LeakFinding[] {
  return GitleaksReportSchema.parse(JSON.parse(json)).map((r) => ({ file: r.File, rule: r.RuleID, line: r.StartLine, commit: r.Commit }));
}

/** `gitleaks git --log-opts=<base>..<head> --redact` over the bare mirror. Exit 1 means leaks were found. */
export async function runGitleaks(mirror: string, baseSha: string, headSha: string, binary = "gitleaks"): Promise<LeakFinding[]> {
  const dir = mkdtempSync(path.join(tmpdir(), "nc-gitleaks-"));
  const report = path.join(dir, "report.json");
  try {
    const args = ["git", `--log-opts=${baseSha}..${headSha}`, "--redact", "--report-format", "json", "--report-path", report, mirror];
    await run(binary, args, { timeout: GITLEAKS_TIMEOUT_MS }).catch((error: { code?: unknown }) => {
      if (error.code !== 1) {
        throw error;
      }
    });
    return parseGitleaksReport(readFileSync(report, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Is `sha` reachable from a branch or tag in our bare mirror of `repo` (fetched with refs/heads and refs/tags
 * only, never refs/pull)? Another repo's SHA can't be checked here: undefined.
 */
export function mirrorReachability(mirror: string, mirroredRepo: string) {
  return async (repo: string, sha: string): Promise<boolean | undefined> => {
    if (repo.toLowerCase() !== mirroredRepo.toLowerCase()) {
      return undefined;
    }
    try {
      const { stdout } = await run("git", ["-C", mirror, "for-each-ref", "--contains", sha, "refs/heads", "refs/tags"], {
        timeout: GIT_TIMEOUT_MS,
      });
      return stdout.trim().length > 0;
    } catch {
      // Git refuses a SHA it doesn't have: it is on no branch or tag we know.
      return false;
    }
  };
}
