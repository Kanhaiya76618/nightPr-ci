import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PROCESS_LIST_TIMEOUT_MS } from "../constants.js";

/**
 * What this process started outside itself, and how to stop it without waiting. Programs (Tirion, git, the docker CLI)
 * are its descendants, often in process groups of their own. A container belongs to the Docker daemon and outlives the
 * CLI that started it, so every container we start carries this process's label.
 */
const PGREP = "/usr/bin/pgrep";
const OWNER_LABEL = `nightcrawler.owner=${process.pid}-${randomUUID()}`;
let startedContainers = false;

/** `docker run` / `docker create` arguments that mark a container as this process's own. */
export function ownerLabelArgs(): string[] {
  startedContainers = true;
  return ["--label", OWNER_LABEL];
}

function childrenOf(pids: readonly number[]): number[] {
  try {
    const out = execFileSync(PGREP, ["-P", pids.join(",")], { encoding: "utf8", timeout: PROCESS_LIST_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\n").map(Number).filter((pid) => pid > 1);
  } catch {
    return []; // pgrep exits 1 when there are none.
  }
}

function kill(pid: number): boolean {
  try {
    process.kill(pid, "SIGKILL");
    return true;
  } catch {
    return false; // Already gone, or (for a group) not a group leader.
  }
}

/** SIGKILL every descendant of `pid`, and the process group of each one that leads its own. Returns how many there were. */
export function killDescendants(pid: number): number {
  const found = new Set<number>();
  // The whole tree is read before anything dies: a killed parent's children can't be found any more.
  let level = childrenOf([pid]);
  while (level.length > 0) {
    level.forEach((p) => found.add(p));
    level = childrenOf(level).filter((p) => !found.has(p));
  }
  for (const p of found) {
    kill(-p);
    kill(p);
  }
  return found.size;
}

/** Lists the containers with our label and removes them; `$1` is the docker binary, `$2` the label. */
const REMOVE_SCRIPT = 'ids=$("$1" ps -aq --filter "label=$2"); [ -z "$ids" ] || "$1" rm -f -v $ids';

/** Remove this process's containers from a detached helper: it finishes after we exit, and we don't wait for Docker. */
export function removeOwnContainers(docker: string): void {
  if (!startedContainers) {
    return;
  }
  spawn("/bin/sh", ["-c", REMOVE_SCRIPT, "sh", docker, OWNER_LABEL], { detached: true, stdio: "ignore" }).unref();
}
