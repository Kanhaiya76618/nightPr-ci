import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { LogLine } from "../src/log/night-log.js";
import type { Paths } from "../src/paths.js";

/** Every line of a workspace's night logs (all nights). */
export function readLog(paths: Paths, workspaceId: string): LogLine[] {
  const dir = path.dirname(paths.runLog(workspaceId, "2000-01-01"));
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) => readFileSync(path.join(dir, f), "utf8").split("\n"))
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as LogLine);
}

/** Poll until `check` returns true, or fail after `timeoutMs`. */
export async function waitFor(check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`condition not met within ${timeoutMs} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
