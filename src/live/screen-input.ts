import { z } from "zod";
import { REGISTRY_TIMEOUT_MS } from "../constants.js";
import type { Coordinate, LeakFinding, ScreenInput, SentinelPorts } from "../sentinel/types.js";
import type { GithubReader } from "../schedule/sources.js";
import { queryOsv } from "../sentinel/adapters.js";
import { commitsIn, fileAt, filesIn } from "./git.js";

/**
 * The live Screen input: commits and files from the bare mirror, author logins and signature verification from
 * the GitHub API, PR text, and the dependency coordinates before and after (pom.xml, package.json). All of it
 * is data; Screen reads it and nothing in it runs.
 */
export interface ScreenSource {
  readonly mirror: string;
  /** `owner/name` */
  readonly repo: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly github: GithubReader;
  /** PR title and body when the case is about a PR. */
  readonly pr?: { readonly number: number; readonly title: string; readonly body: string };
}

const CommitMetaSchema = z.object({
  author: z.object({ login: z.string() }).nullable().optional(),
  commit: z.object({ verification: z.object({ verified: z.boolean(), reason: z.string() }).optional() }),
});

export async function liveScreenInput(src: ScreenSource): Promise<ScreenInput> {
  const raw = await commitsIn(src.mirror, src.baseSha, src.headSha);
  const commits = await Promise.all(raw.map(async (c) => {
    const meta = CommitMetaSchema.safeParse(await src.github.getJson(`/repos/${src.repo}/commits/${c.sha}`));
    const login = meta.success ? (meta.data.author?.login ?? null) : null;
    const verification = meta.success ? (meta.data.commit.verification ?? { verified: false, reason: "unknown" }) : { verified: false, reason: "unknown" };
    return { sha: c.sha, message: c.message, authorLogin: login, authorName: c.authorName, verification };
  }));
  const texts = [
    ...(src.pr === undefined ? [] : [
      { source: "pr_title" as const, ref: `#${src.pr.number}`, text: src.pr.title },
      { source: "pr_body" as const, ref: `#${src.pr.number}`, text: src.pr.body },
    ]),
    ...raw.map((c) => ({ source: "commit_message" as const, ref: c.sha, text: c.message })),
  ];
  return {
    repo: src.repo,
    baseSha: src.baseSha,
    headSha: src.headSha,
    commits,
    files: await filesIn(src.mirror, src.baseSha, src.headSha),
    dependencies: { before: await coordinatesAt(src.mirror, src.baseSha), after: await coordinatesAt(src.mirror, src.headSha) },
    texts,
  };
}

async function coordinatesAt(mirror: string, sha: string): Promise<Coordinate[]> {
  const pom = await fileAt(mirror, sha, "pom.xml");
  const pkg = await fileAt(mirror, sha, "package.json");
  return [...(pom === undefined ? [] : mavenCoordinates(pom)), ...(pkg === undefined ? [] : npmCoordinates(pkg))];
}

/** The text between `<tag>` and `</tag>` inside `block`, or undefined. Parsed with indexOf (no regex backtracking). */
function tagText(block: string, tag: string): string | undefined {
  const start = block.indexOf(`<${tag}>`);
  const end = start < 0 ? -1 : block.indexOf(`</${tag}>`, start);
  return end < 0 ? undefined : block.slice(start + tag.length + 2, end).trim();
}

/** `<dependency>` blocks with a literal version (a `${property}` version can't be checked: left out). */
export function mavenCoordinates(pom: string): Coordinate[] {
  const out: Coordinate[] = [];
  for (let at = pom.indexOf("<dependency>"); at >= 0; at = pom.indexOf("<dependency>", at + 1)) {
    const end = pom.indexOf("</dependency>", at);
    if (end < 0) {
      break;
    }
    const block = pom.slice(at, end);
    const [g, a, v] = [tagText(block, "groupId"), tagText(block, "artifactId"), tagText(block, "version")];
    if (g !== undefined && a !== undefined && v !== undefined && !v.includes("${")) {
      out.push({ ecosystem: "Maven", name: `${g}:${a}`, version: v });
    }
  }
  return out;
}

const PackageSchema = z.object({
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
});

/** Exact versions only (`1.2.3`, or `^1.2.3` read as 1.2.3); tags and URLs are left out. */
export function npmCoordinates(text: string): Coordinate[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return [];
  }
  const parsed = PackageSchema.safeParse(json);
  if (!parsed.success) {
    return [];
  }
  const all = { ...parsed.data.dependencies, ...parsed.data.devDependencies };
  return Object.entries(all).flatMap(([name, spec]) => {
    const version = spec.replace(/^[\^~=]/, "");
    return isExactVersion(version) ? [{ ecosystem: "npm" as const, name, version }] : [];
  });
}

const isDigit = (c: string): boolean => c >= "0" && c <= "9";
const isVersionChar = (c: string): boolean => isDigit(c) || (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || "_.+-".includes(c);

/**
 * `<digits>.<digits>.<digit><version chars>`: what `^\d+\.\d+\.\d+[\w.+-]*$` matched, checked in one linear
 * pass with no regex, so a long hostile version can't make it backtrack (typescript:S8786).
 */
function isExactVersion(version: string): boolean {
  const first = version.indexOf(".");
  const second = first < 0 ? -1 : version.indexOf(".", first + 1);
  if (second < 0) {
    return false;
  }
  const major = version.slice(0, first);
  const minor = version.slice(first + 1, second);
  const rest = version.slice(second + 1);
  const digits = (s: string): boolean => s.length > 0 && [...s].every(isDigit);
  return digits(major) && digits(minor) && isDigit(rest.charAt(0)) && [...rest].every(isVersionChar);
}

/** Publish time from Maven Central or the npm registry; undefined when unknown (Screen then holds it). */
export function registryPublishedAt(fetchImpl: typeof fetch) {
  return async (c: Coordinate): Promise<Date | undefined> => {
    try {
      if (c.ecosystem === "npm") {
        const res = await fetchImpl(`https://registry.npmjs.org/${encodeURIComponent(c.name)}`, { signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS) });
        const time = res.ok ? (((await res.json()) as { time?: Record<string, string> }).time ?? {}) : {};
        return time[c.version] === undefined ? undefined : new Date(time[c.version] ?? "");
      }
      const [g = "", a = ""] = c.name.split(":");
      const q = encodeURIComponent(`g:"${g}" AND a:"${a}" AND v:"${c.version}"`);
      const res = await fetchImpl(`https://search.maven.org/solrsearch/select?q=${q}&wt=json`, { signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS) });
      const docs = res.ok ? (((await res.json()) as { response?: { docs?: { timestamp?: number }[] } }).response?.docs ?? []) : [];
      const ts = docs[0]?.timestamp;
      return ts === undefined ? undefined : new Date(ts);
    } catch {
      return undefined;
    }
  };
}

/** The Sentinel's outside world for a live case. */
export function liveSentinelPorts(input: {
  reachable: SentinelPorts["reachable"];
  gitleaks: (baseSha: string, headSha: string) => Promise<readonly LeakFinding[]>;
  fetchImpl: typeof fetch;
}): SentinelPorts {
  return {
    reachable: input.reachable,
    scanSecrets: (base, head) => (base === head ? Promise.resolve([]) : input.gitleaks(base, head)),
    osv: (coords) => (coords.length === 0 ? Promise.resolve([]) : queryOsv(coords, input.fetchImpl)),
    publishedAt: registryPublishedAt(input.fetchImpl),
  };
}
