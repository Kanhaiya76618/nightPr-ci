import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import type { Sandbox } from "@future-agi/omega-core";
import { PREFETCH_TIMEOUT_MS } from "../constants.js";
import { artifactFile, isGetCoordinate } from "./coordinates.js";
import { dependencyGetCommand, lastLines, pomFiles, pomHash, scratchCopy } from "./reproducer.js";

export { MAX_MISSING_ARTIFACTS } from "../constants.js";
export { parseMissingArtifacts, parseSurefireVersions, toGetCoordinate } from "./coordinates.js";

/** What one self-heal fetch did with each coordinate it was given. */
export interface ArtifactFetch {
  readonly fetched: readonly string[];
  /** Already in the shared cache (check-before-act): not fetched again. */
  readonly alreadyPresent: readonly string[];
  readonly failed: readonly { readonly coordinate: string; readonly reason: string }[];
}

export interface FetchArtifactsInput {
  readonly worktree: string;
  readonly cacheRoot: string;
  readonly scratchRoot: string;
  /** The prefetch container (network on, a scratch copy of the poms, the shared cache its only other mount). */
  readonly sandbox: (scratch: string, cacheDir: string) => Pick<Sandbox, "run">;
  readonly coordinates: readonly string[];
}

const FETCH_REASON_LINES = 5;

/**
 * Self-heal: fetch exactly the artifacts an offline test run said were missing (`mvn dependency:get
 * -Dartifact=g:a:v -Dtransitive=true`) into the shared cache, in the same locked-down prefetch container as the
 * prefetch: a scratch copy of the poms, never the worktree. A coordinate already in the cache is not fetched again;
 * one that is not a plain Maven coordinate is refused, never put in a command.
 */
export async function fetchMissingArtifacts(input: FetchArtifactsInput): Promise<ArtifactFetch> {
  const hash = pomHash(input.worktree);
  if (hash === undefined) {
    return { fetched: [], alreadyPresent: [], failed: input.coordinates.map((coordinate) => ({ coordinate, reason: "no pom.xml" })) };
  }
  const cacheDir = path.join(input.cacheRoot, hash);
  const fetched: string[] = [];
  const alreadyPresent: string[] = [];
  const failed: { coordinate: string; reason: string }[] = [];
  const wanted = input.coordinates.filter((c) => {
    if (!isGetCoordinate(c)) {
      failed.push({ coordinate: c, reason: "not a Maven coordinate" });
      return false;
    }
    if (existsSync(artifactFile(cacheDir, c))) {
      alreadyPresent.push(c);
      return false;
    }
    return true;
  });
  if (wanted.length === 0) {
    return { fetched, alreadyPresent, failed };
  }
  const scratch = scratchCopy(input.worktree, input.scratchRoot, pomFiles(input.worktree));
  try {
    const sandbox = input.sandbox(scratch, cacheDir);
    for (const coordinate of wanted) {
      const result = await sandbox.run({ command: "sh", args: ["-c", dependencyGetCommand(coordinate)], timeoutMs: PREFETCH_TIMEOUT_MS });
      if (result.exitCode === 0) {
        fetched.push(coordinate);
      } else {
        failed.push({ coordinate, reason: `exit ${result.exitCode}: ${lastLines(`${result.stdout}\n${result.stderr}`, FETCH_REASON_LINES)}` });
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return { fetched, alreadyPresent, failed: failed.sort((a, b) => input.coordinates.indexOf(a.coordinate) - input.coordinates.indexOf(b.coordinate)) };
}
