import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import {
  commentStep,
  labelStep,
  mergeStep,
  openDraftPrStep,
  openIssueStep,
  postReviewStep,
  pushStep,
  type CourierDeps,
} from "../src/courier/actions.js";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import type { CaseContext } from "../src/stages/context.js";
import { runStageEpoch, type StageStep } from "../src/stages/stage-epoch.js";
import { GithubRateLimited, GithubRefusal, LiveGithub } from "../src/tools/github-live.js";
import type { ReviewInput } from "../src/tools/github-port.js";
import { FakeGithub } from "./fake-github.js";

const TOKEN = "github_pat_TESTTOKEN0123456789abcdefghij";
const CASE = "0123456789ab";
const SHA = "5e1d0c93b7a2f4e6d8c0b1a3f5e7d9c2b4a6f8e0";
const BRANCH = `nightcrawler/${CASE}`;
const noSleep = async (): Promise<void> => undefined;

function client(fake: FakeGithub, fetchImpl: typeof fetch = fake.fetch, sleeps: number[] = []): LiveGithub {
  return new LiveGithub({ repo: fake.repo, token: TOKEN, fetchImpl, sleep: async (ms) => { sleeps.push(ms); } });
}

/** A fake with the case branch pushed and PR #1 open (ready for review unless `draft`). */
function withPr(draft = false): FakeGithub {
  const fake = new FakeGithub();
  fake.refs.set(BRANCH, SHA);
  fake.pulls.push({ number: 1, node_id: "PR_1", head: { ref: BRANCH, sha: SHA }, base: { ref: "night-integration" }, draft, merged: false });
  return fake;
}

const review = (over: Partial<ReviewInput> = {}): ReviewInput => ({ prNumber: 1, headSha: SHA, event: "COMMENT", body: "b", comments: [], ...over });

describe("LiveGithub refusals (before any write reaches GitHub)", () => {
  it("pushes only to nightcrawler/* branches, never night-integration or the default branch", async () => {
    const fake = new FakeGithub();
    const gh = client(fake);
    for (const branch of ["main", "master", "night-integration", "nightcrawler/../main", "feature/x", "refs/heads/main"]) {
      await expect(gh.push(branch, SHA), branch).rejects.toBeInstanceOf(GithubRefusal);
    }
    fake.defaultBranch = BRANCH;
    await expect(gh.push(BRANCH, SHA)).rejects.toThrow(/default branch/);
    expect(fake.writes()).toEqual([]);
  });

  it("opens draft PRs only from nightcrawler/* into night-integration", async () => {
    const fake = new FakeGithub();
    const gh = client(fake);
    await expect(gh.openDraftPR({ head: "feature/x", base: "night-integration", title: "t", body: "b" })).rejects.toThrow(/head/);
    await expect(gh.openDraftPR({ head: BRANCH, base: "main", title: "t", body: "b" })).rejects.toThrow(/night-integration/);
    fake.defaultBranch = "night-integration";
    await expect(gh.openDraftPR({ head: BRANCH, base: "night-integration", title: "t", body: "b" })).rejects.toThrow(/default branch/);
    expect(fake.writes()).toEqual([]);
  });

  it("merges only PRs whose base is night-integration and whose head is a case branch at the expected SHA", async () => {
    const fake = withPr();
    fake.pulls.push({ number: 2, node_id: "PR_2", head: { ref: BRANCH, sha: SHA }, base: { ref: "main" }, draft: false, merged: false });
    fake.pulls.push({ number: 3, node_id: "PR_3", head: { ref: "feature/x", sha: SHA }, base: { ref: "night-integration" }, draft: false, merged: false });
    const gh = client(fake);
    await expect(gh.mergeIntoNightIntegration(2, SHA)).rejects.toThrow(/night-integration/);
    await expect(gh.mergeIntoNightIntegration(3, SHA)).rejects.toThrow(/head/);
    await expect(gh.mergeIntoNightIntegration(1, "f".repeat(40))).rejects.toThrow(/head SHA/);
    expect(fake.writes()).toEqual([]);
  });

  it("sends reviews only with the event COMMENT, even if a caller forces another value", async () => {
    const fake = withPr();
    const gh = client(fake);
    await expect(gh.postReview(review({ event: "APPROVE" as unknown as "COMMENT" }))).rejects.toBeInstanceOf(GithubRefusal);
    await gh.postReview(review());
    expect(fake.writes().map((w) => (w.body as { event: string }).event)).toEqual(["COMMENT"]);
  });

  it("refuses issue and comment numbers that aren't positive integers", async () => {
    const gh = client(new FakeGithub());
    await expect(gh.comment(0, "x")).rejects.toBeInstanceOf(GithubRefusal);
    await expect(gh.addLabel(-3, "x")).rejects.toBeInstanceOf(GithubRefusal);
  });
});

describe("LiveGithub writes", () => {
  it("creates the branch ref, then fast-forwards it without force", async () => {
    const fake = new FakeGithub();
    const gh = client(fake);
    await gh.push(BRANCH, SHA);
    await gh.push(BRANCH, "a".repeat(40));
    expect(fake.writes().map((w) => [w.method, w.body])).toEqual([
      ["POST", { ref: `refs/heads/${BRANCH}`, sha: SHA }],
      ["PATCH", { sha: "a".repeat(40), force: false }],
    ]);
    expect(await gh.remoteBranchSha(BRANCH)).toBe("a".repeat(40));
    expect(await gh.remoteBranchSha("nightcrawler/none")).toBeUndefined();
  });

  it("uploads the commit's objects first when given a transport, then sets the ref only if needed", async () => {
    const fake = new FakeGithub();
    const uploaded: string[] = [];
    const gh = new LiveGithub({ repo: fake.repo, token: TOKEN, fetchImpl: fake.fetch, sleep: noSleep,
      uploadObjects: async (branch, sha) => { uploaded.push(`${branch}@${sha}`); fake.refs.set(branch, sha); } });
    await gh.push(BRANCH, SHA);
    expect(uploaded).toEqual([`${BRANCH}@${SHA}`]);
    expect(fake.writes()).toEqual([]);
  });

  it("marks the draft ready, then merges into night-integration", async () => {
    const fake = withPr(true);
    await client(fake).mergeIntoNightIntegration(1, SHA);
    expect(fake.pulls[0]).toMatchObject({ draft: false, merged: true });
    expect(await client(fake).isAncestor(SHA, "night-integration")).toBe(true);
  });

  it("sends the token only in the Authorization header", async () => {
    const fake = withPr();
    await client(fake).comment(1, "hello");
    expect(fake.requests.every((r) => r.headers["authorization"] === `Bearer ${TOKEN}`)).toBe(true);
    expect(fake.requests.every((r) => !r.path.includes(TOKEN))).toBe(true);
  });
});

describe("LiveGithub retries", () => {
  it("retries GETs on 5xx with backoff", async () => {
    const fake = withPr();
    fake.failures = [{ method: "GET", pathStartsWith: `/repos/o/r/issues/1/comments`, status: 502, times: 2 }];
    const sleeps: number[] = [];
    expect(await client(fake, fake.fetch, sleeps).hasComment(1, "m")).toBe(false);
    expect(sleeps).toEqual([1_000, 2_000]);
  });

  it("waits out a secondary rate limit on a write, using retry-after", async () => {
    const fake = withPr();
    fake.failures = [{ method: "POST", pathStartsWith: "/repos/o/r/issues/1/comments", status: 403, times: 1, headers: { "retry-after": "3" }, message: "You have exceeded a secondary rate limit" }];
    const sleeps: number[] = [];
    await client(fake, fake.fetch, sleeps).comment(1, "<!-- nightcrawler:x:y -->");
    expect(sleeps).toEqual([3_000]);
    expect(fake.comments.get(1)).toHaveLength(1);
  });

  /** A connection that drops on the first `times` comment POSTs, before or after GitHub applied them. */
  const dropping = (fake: FakeGithub, times: number, afterApply: boolean): typeof fetch => {
    let left = times;
    return async (input, init) => {
      if (init?.method !== "POST" || left === 0) {
        return fake.fetch(input, init);
      }
      left -= 1;
      if (afterApply) {
        await fake.fetch(input, init);
      }
      throw new TypeError("fetch failed");
    };
  };
  const NOTE = `<!-- nightcrawler:${CASE}:report -->`;

  it("retries a write whose connection dropped instead of calling it done", async () => {
    const fake = withPr();
    const gh = client(fake, dropping(fake, 1, false));
    await gh.comment(1, `${NOTE}\nhello`);
    expect(await gh.hasComment(1, NOTE)).toBe(true);
  });

  it("does not repeat a write that landed before the connection dropped", async () => {
    const fake = withPr();
    await client(fake, dropping(fake, 1, true)).comment(1, `${NOTE}\nhello`);
    expect(fake.writes().length).toBe(1);
  });

  it("fails, never reports success, when GitHub can't be reached at all", async () => {
    const fake = withPr();
    await expect(client(fake, async () => { throw new TypeError("fetch failed"); }).comment(1, `${NOTE}\nhello`)).rejects.toThrow(/could not be reached/);
    await expect(client(fake, async () => { throw new TypeError("fetch failed"); }).hasComment(1, NOTE)).rejects.toThrow(/could not be reached/);
  });

  it("re-checks before retrying a write that failed with 5xx after it landed: no duplicate", async () => {
    const fake = withPr();
    fake.failures = [{ method: "POST", pathStartsWith: "/repos/o/r/issues/1/comments", status: 502, times: 1, afterApply: true }];
    await client(fake).comment(1, "<!-- nightcrawler:x:report -->\nhi");
    expect(fake.comments.get(1)).toHaveLength(1);
  });

  it("gives up after its retries with a message that names the call but not the token", async () => {
    const fake = withPr();
    fake.failures = [{ method: "GET", pathStartsWith: "/repos/o/r/issues/1/labels", status: 503, times: 9 }];
    const error = (await client(fake).hasLabel(1, "x").catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("GitHub GET /repos/o/r/issues/1/labels answered HTTP 503");
    expect(error.message).not.toContain(TOKEN);
  });

  it("source reads: 404 and 422 are 'nothing there', and a rate limit throws its reset time instead of sleeping", async () => {
    const fake = new FakeGithub();
    let now = 1_000_000;
    const gh = new LiveGithub({ repo: fake.repo, token: TOKEN, fetchImpl: fake.fetch, sleep: async () => { throw new Error("must not sleep"); }, now: () => now });
    expect(await gh.getJson("/repos/o/r/git/ref/heads/night-integration")).toBeUndefined();
    fake.failures = [{ method: "GET", pathStartsWith: "/repos/o/r/pulls", status: 403, times: 1, headers: { "retry-after": "120" }, message: "secondary rate limit" }];
    const limited = await gh.getJson("/repos/o/r/pulls").catch((e: unknown) => e);
    expect(limited).toBeInstanceOf(GithubRateLimited);
    expect((limited as GithubRateLimited).untilMs).toBe(now + 120_000);
    now += 1;
    const before = fake.requests.length;
    await expect(gh.getJson("/repos/o/r/pulls")).rejects.toBeInstanceOf(GithubRateLimited);
    expect(fake.requests.length).toBe(before);
    now += 120_000;
    expect(await gh.getJson("/repos/o/r/pulls")).toEqual([]);
  });

  it("uses ETags: a 304 answer serves the cached body", async () => {
    const fake = withPr();
    const gh = client(fake);
    expect(await gh.remoteBranchSha(BRANCH)).toBe(SHA);
    const plain = fake.fetch;
    const notModified = (async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      return headers["if-none-match"] === `"ref-${SHA}"` ? new Response(null, { status: 304 }) : plain(url, init);
    }) as unknown as typeof fetch;
    const cached = new LiveGithub({ repo: fake.repo, token: TOKEN, fetchImpl: notModified, sleep: noSleep });
    expect(await cached.remoteBranchSha(BRANCH)).toBe(SHA);
    expect(await cached.remoteBranchSha(BRANCH)).toBe(SHA);
  });
});

type Build = (d: CourierDeps) => StageStep;
const ACTIONS: Record<string, Build> = {
  push: (d) => pushStep(d, BRANCH, "b".repeat(40)),
  openDraftPR: (d) => openDraftPrStep(d, { head: BRANCH, title: "Fix", body: "body" }),
  comment: (d) => commentStep(d, 1, "report", "tests x3 passed"),
  addLabel: (d) => labelStep(d, 1, "nightcrawler"),
  openIssue: (d) => openIssueStep(d, "plan", "Plan", "body"),
  postReview: (d) => postReviewStep(d, { prNumber: 1, headSha: SHA, body: "review", comments: [] }),
  mergeIntoNightIntegration: (d) => mergeStep(d, 1, SHA, { cloudGatePassed: true, promotion: "promote" }),
};

function ctxFor(paths: Paths, journal: SqliteOmegaDurableTaskJournalStore): CaseContext {
  return {
    payload: { caseId: CASE, workspaceId: "team-a", repo: "repo", kind: "test_failure", title: "t", night: "2026-12-19" },
    journal, log: new NightLog(paths, "team-a"), resumed: false,
  } as unknown as CaseContext;
}

describe("Courier over the live client", () => {
  for (const [name, build] of Object.entries(ACTIONS)) {
    it(`${name}: check-before-act skips a second run`, async () => {
      const fake = name === "openDraftPR" ? (() => { const f = new FakeGithub(); f.refs.set(BRANCH, SHA); return f; })() : withPr();
      const gh = client(fake);
      await build({ github: gh, caseId: CASE }).run({ idempotencyKey: "k", prior: {} });
      const writes = fake.writes().length;
      const second = await build({ github: gh, caseId: CASE }).run({ idempotencyKey: "k", prior: {} });
      expect(second).toMatchObject({ idempotentSkip: true });
      expect(fake.writes()).toHaveLength(writes);
    });

    it(`${name}: a crash after GitHub accepted the write, then a restart, makes no duplicate`, async () => {
      const fake = name === "openDraftPR" ? (() => { const f = new FakeGithub(); f.refs.set(BRANCH, SHA); return f; })() : withPr();
      const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-live-")));
      const journal1 = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
      let accepted: () => void = () => undefined;
      const landed = new Promise<void>((resolve) => { accepted = resolve; });
      // Writes reach GitHub, but the response never comes back: the process "dies" with the journal at started.
      const dying = (async (url: string, init: RequestInit) => {
        if ((init.method ?? "GET") === "GET") {
          return fake.fetch(url, init);
        }
        void fake.fetch(url, init);
        accepted();
        return new Promise<Response>(() => undefined);
      }) as unknown as typeof fetch;
      void runStageEpoch(ctxFor(paths, journal1), "deliver", [build({ github: client(fake, dying), caseId: CASE })]);
      await landed;
      const writesBefore = fake.writes().length;

      const journal2 = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
      const epoch = await runStageEpoch({ ...ctxFor(paths, journal2), resumed: true } as CaseContext, "deliver", [build({ github: client(fake), caseId: CASE })]);
      journal2.close();
      journal1.close();
      expect(Object.values(epoch.results)[0]).toMatchObject({ idempotentSkip: true });
      expect(fake.writes()).toHaveLength(writesBefore);
    });
  }
});
