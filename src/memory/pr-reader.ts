import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { GITHUB_TIMEOUT_MS } from "../constants.js";

const GITHUB_API = "https://api.github.com";

interface CachedResponse {
  readonly etag: string;
  readonly body: unknown;
}

/**
 * Read-only GitHub GETs with ETags: a stored ETag goes out as `If-None-Match`, and a `304` (which doesn't count
 * against the rate limit) returns the stored body. The cache file is per workspace. No write method exists.
 */
export class GithubReader {
  private cache: Record<string, CachedResponse>;

  constructor(
    private readonly options: { readonly token?: string; readonly cacheFile: string; readonly fetchImpl?: typeof fetch },
  ) {
    this.cache = existsSync(options.cacheFile) ? (JSON.parse(readFileSync(options.cacheFile, "utf8")) as Record<string, CachedResponse>) : {};
  }

  async get(apiPath: string): Promise<unknown> {
    const url = `${GITHUB_API}${apiPath}`;
    const cached = this.cache[url];
    const headers: Record<string, string> = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
    if (this.options.token !== undefined) {
      headers["authorization"] = `Bearer ${this.options.token}`;
    }
    if (cached !== undefined) {
      headers["if-none-match"] = cached.etag;
    }
    const res = await (this.options.fetchImpl ?? fetch)(url, { method: "GET", headers, signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
    if (res.status === 304 && cached !== undefined) {
      return cached.body;
    }
    if (!res.ok) {
      throw new Error(`GitHub GET ${apiPath} answered HTTP ${res.status}`);
    }
    const body: unknown = await res.json();
    const etag = res.headers.get("etag");
    if (etag !== null) {
      this.cache = { ...this.cache, [url]: { etag, body } };
      this.save();
    }
    return body;
  }

  private save(): void {
    mkdirSync(path.dirname(this.options.cacheFile), { recursive: true });
    const tmp = `${this.options.cacheFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.cache));
    renameSync(tmp, this.options.cacheFile);
  }
}

const PullSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  body: z.string().nullable(),
  merged_at: z.string().nullable(),
  labels: z.array(z.object({ name: z.string() })).default([]),
});
const FileSchema = z.object({ filename: z.string(), additions: z.number(), deletions: z.number(), status: z.string() });
const ReviewSchema = z.object({ body: z.string().nullable(), state: z.string() });
const CommentSchema = z.object({ body: z.string(), path: z.string().optional() });

/** One closed PR with what the Historian needs from it. All text is untrusted data. */
export interface PullRecord {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly merged: boolean;
  readonly labels: readonly string[];
  readonly files: readonly { readonly path: string; readonly added: number; readonly removed: number; readonly status: string }[];
  readonly reviews: readonly string[];
}

/**
 * Closed PRs newer than `afterNumber` (merged and closed without merge), most recent first, with their files,
 * reviews and review comments. `limit` caps the first night (`learn.mergedPrs`).
 */
export async function readClosedPulls(reader: GithubReader, repo: string, afterNumber: number, limit: number): Promise<PullRecord[]> {
  const list = z.array(PullSchema).parse(await reader.get(`/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=${limit}`));
  const fresh = list.filter((p) => p.number > afterNumber).slice(0, limit);
  const out: PullRecord[] = [];
  for (const p of fresh) {
    const files = z.array(FileSchema).parse(await reader.get(`/repos/${repo}/pulls/${p.number}/files`));
    const reviews = z.array(ReviewSchema).parse(await reader.get(`/repos/${repo}/pulls/${p.number}/reviews`));
    const comments = z.array(CommentSchema).parse(await reader.get(`/repos/${repo}/pulls/${p.number}/comments`));
    out.push({
      number: p.number,
      title: p.title,
      body: p.body ?? "",
      merged: p.merged_at !== null,
      labels: p.labels.map((l) => l.name),
      files: files.map((f) => ({ path: f.filename, added: f.additions, removed: f.deletions, status: f.status })),
      reviews: [...reviews.map((r) => r.body ?? ""), ...comments.map((c) => c.body)].filter((t) => t.trim().length > 0),
    });
  }
  return out;
}
