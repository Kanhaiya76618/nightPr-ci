import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { GIT_FETCH_TIMEOUT_MS, GIT_TIMEOUT_MS } from "../constants.js";
import { parseAddedLines, parseNameStatus, parseNumstat } from "../tools/changeset.js";
import type { ScreenFile } from "../sentinel/types.js";

/**
 * git for live cases: a bare mirror of the target (branches and tags only, never refs/pull, so the imposter
 * check means something), a detached worktree per case, and the push of a case commit. The token goes to git
 * through `GIT_CONFIG_*` environment variables as an HTTP header: never in a URL, an argument or a log line.
 */
const run = promisify(execFile);

/** Where a fetched PR head is kept: outside refs/heads and refs/tags, so it never counts as reachable. */
const PR_REF_PREFIX = "refs/nc-pr/";
const MAX_BUFFER = 64 * 1024 * 1024;

export function authEnv(token: string | undefined): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (token === undefined || token === "") {
    return base;
  }
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return { ...base, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` };
}

export async function git(cwd: string, args: readonly string[], options: { token?: string; timeoutMs?: number } = {}): Promise<string> {
  try {
    const { stdout } = await run("git", ["-C", cwd, ...args], {
      timeout: options.timeoutMs ?? GIT_TIMEOUT_MS, maxBuffer: MAX_BUFFER, env: authEnv(options.token),
    });
    return stdout;
  } catch (error) {
    // git's own message can echo a URL; keep only the command name and exit code.
    const code = (error as { code?: unknown }).code;
    throw new Error(`git ${args[0] ?? ""} failed (exit ${String(code ?? "?")})`, { cause: error });
  }
}

/** Create the bare mirror once, then fetch branches and tags (pruned). */
export async function syncMirror(mirror: string, remoteUrl: string, token?: string): Promise<void> {
  if (!existsSync(path.join(mirror, "HEAD"))) {
    mkdirSync(mirror, { recursive: true });
    await git(mirror, ["init", "-q", "--bare"]);
  }
  await git(mirror, ["fetch", "-q", "--prune", "--no-tags", remoteUrl, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"],
    { ...(token === undefined ? {} : { token }), timeoutMs: GIT_FETCH_TIMEOUT_MS });
}

/** Fetch a PR's head into `refs/nc-pr/<n>` (a fork's commits are not in the mirror's branches). */
export async function fetchPullHead(mirror: string, remoteUrl: string, prNumber: number, token?: string): Promise<void> {
  await git(mirror, ["fetch", "-q", "--no-tags", remoteUrl, `+refs/pull/${prNumber}/head:${PR_REF_PREFIX}${prNumber}`],
    { ...(token === undefined ? {} : { token }), timeoutMs: GIT_FETCH_TIMEOUT_MS });
}

export async function revParse(repo: string, rev: string): Promise<string> {
  return (await git(repo, ["rev-parse", "--verify", `${rev}^{commit}`])).trim();
}

/** The merge base of two commits, or `head` itself when they share none. */
export async function mergeBase(repo: string, a: string, b: string): Promise<string> {
  try {
    return (await git(repo, ["merge-base", a, b])).trim();
  } catch {
    return b;
  }
}

/** A detached worktree at `sha` (kept across a crash: an existing one is reused as it is). */
export async function ensureWorktree(mirror: string, worktree: string, sha: string): Promise<void> {
  if (existsSync(path.join(worktree, ".git"))) {
    return;
  }
  mkdirSync(path.dirname(worktree), { recursive: true });
  await git(mirror, ["worktree", "prune"]);
  await git(mirror, ["worktree", "add", "-q", "--detach", worktree, sha]);
}

/** Push a case commit to `refs/heads/<branch>` on the target. Never forced: git refuses a non-fast-forward. */
export async function pushCommit(worktree: string, remoteUrl: string, branch: string, sha: string, token?: string): Promise<void> {
  await git(worktree, ["push", "-q", remoteUrl, `${sha}:refs/heads/${branch}`],
    { ...(token === undefined ? {} : { token }), timeoutMs: GIT_FETCH_TIMEOUT_MS });
}

export interface RawCommit {
  readonly sha: string;
  readonly authorName: string;
  readonly message: string;
}

/** Commits in base..head, oldest first. */
export async function commitsIn(repo: string, base: string, head: string): Promise<RawCommit[]> {
  if (base === head) {
    return [];
  }
  const out = await git(repo, ["log", "--reverse", "--format=%H%x00%an%x00%B%x1e", `${base}..${head}`]);
  return out.split("\u001e").map((r) => r.replace(/^\n/, "")).filter((r) => r.trim() !== "").map((record) => {
    const [sha = "", authorName = "", message = ""] = record.split("\u0000");
    return { sha, authorName, message: message.trim() };
  });
}

/** Changed files with their added lines (data only: nothing from the repo runs). */
export async function filesIn(repo: string, base: string, head: string): Promise<ScreenFile[]> {
  if (base === head) {
    return [];
  }
  const range = `${base}..${head}`;
  const statuses = parseNameStatus(await git(repo, ["diff", "--name-status", range]));
  const added = parseAddedLines(await git(repo, ["diff", "--unified=0", "--no-color", range]));
  const numstat = await git(repo, ["diff", "--numstat", range]);
  const binary = new Set(numstat.split("\n").filter((l) => l.startsWith("-\t-\t")).map((l) => l.split("\t").slice(2).join("\t")));
  return parseNumstat(numstat).map((f) => ({
    path: f.path, status: statuses.get(f.path) ?? "M", added: added.get(f.path) ?? [], binary: binary.has(f.path),
  }));
}

/** A file's content at a commit, or undefined when it doesn't exist there. */
export async function fileAt(repo: string, sha: string, file: string): Promise<string | undefined> {
  try {
    return await git(repo, ["show", `${sha}:${file}`]);
  } catch {
    return undefined;
  }
}
