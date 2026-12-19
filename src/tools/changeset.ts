import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { GIT_TIMEOUT_MS } from "../constants.js";
import type { ChangeSet } from "../schemas/case.js";

const run = promisify(execFile);

async function git(worktree: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", worktree, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

/** Commit whatever Tirion left uncommitted on the case branch, as the crew. Returns the head SHA. */
export async function commitWorktree(worktree: string, message: string): Promise<string> {
  if ((await git(worktree, "status", "--porcelain")).trim().length > 0) {
    await git(worktree, "add", "-A");
    await git(worktree, "-c", "user.name=NightCrawler", "-c", "user.email=nightcrawler@users.noreply.github.com", "commit", "-q", "-m", message);
  }
  return (await git(worktree, "rev-parse", "HEAD")).trim();
}

/**
 * The ChangeSet, read from git in the worktree (`--numstat`, `--name-status` and the added lines), never from
 * Tirion's own summary. The guard re-checks it after every run.
 */
export async function readChangeSet(worktree: string, baseSha: string): Promise<ChangeSet> {
  const range = `${baseSha}..HEAD`;
  const headSha = (await git(worktree, "rev-parse", "HEAD")).trim();
  const statuses = parseNameStatus(await git(worktree, "diff", "--name-status", range));
  const added = parseAddedLines(await git(worktree, "diff", "--unified=0", "--no-color", range));
  const files = parseNumstat(await git(worktree, "diff", "--numstat", range)).map((f) => ({
    ...f,
    status: statuses.get(f.path) ?? "M",
    addedLines: added.get(f.path) ?? [],
  }));
  return { baseSha, headSha, files };
}

export function parseNumstat(text: string): { path: string; added: number; removed: number }[] {
  return lines(text).map((line) => {
    const [a = "0", r = "0", ...rest] = line.split("\t");
    // Binary files show `-`; count them as 0 lines (the guard still sees their path).
    return { path: rest.join("\t"), added: a === "-" ? 0 : Number(a), removed: r === "-" ? 0 : Number(r) };
  });
}

export function parseNameStatus(text: string): Map<string, "A" | "M" | "D"> {
  const out = new Map<string, "A" | "M" | "D">();
  for (const line of lines(text)) {
    const parts = line.split("\t");
    const code = parts[0]?.charAt(0) ?? "M";
    const target = parts.at(-1) ?? "";
    // Renames and copies create the new path, so they count as added.
    out.set(target, code === "D" ? "D" : code === "M" ? "M" : "A");
  }
  return out;
}

export function parseAddedLines(diff: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const target = line.slice(4);
      current = target === "/dev/null" ? undefined : [];
      if (current !== undefined) {
        out.set(target.startsWith("b/") ? target.slice(2) : target, current);
      }
    } else if (line.startsWith("+") && current !== undefined) {
      current.push(line.slice(1));
    }
  }
  return out;
}

function lines(text: string): string[] {
  return text.split("\n").filter((l) => l.trim().length > 0);
}
