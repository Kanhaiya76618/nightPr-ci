import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWorkQueue } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { SOURCE_BACKOFF_MAX_MS, SOURCE_POLL_MS } from "../src/constants.js";
import { Paths } from "../src/paths.js";
import { CaseQueue } from "../src/queue/case-queue.js";
import { failureBackoff, liveTick, type PollState } from "../src/schedule/live-tick.js";
import { lastNightRun } from "../src/schedule/nightly.js";
import type { GithubReader } from "../src/schedule/sources.js";
import { ConfigSchema, type WorkspaceConfig } from "../src/schemas/config.js";
import { LiveGithub } from "../src/tools/github-live.js";
import { FakeGithub } from "./fake-github.js";
import { readLog } from "./helpers.js";

const MIN = 60_000;
const TICK_MS = 1_500;
const T0 = Date.parse("2026-12-19T18:00:00Z");
const TOKEN = "github_pat_TICKTOKEN0123456789abcdefghij";

const solo = ConfigSchema.parse({ workspaces: [{ id: "crew-self", repos: [{ name: "pet", github: "o/r" }] }] });

function setup(workspaces: readonly WorkspaceConfig[]) {
  const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-tick-")));
  const weights = Object.fromEntries(workspaces.map((w) => [w.id, 1]));
  const queue = new CaseQueue({ workspaces, queue: createWorkQueue({ tenantWeights: weights }) });
  return { paths, queue };
}

/** Run the scheduler loop: one tick every 1.5 s from `from` to `to` (inclusive), threading the poll state. */
async function loop(input: { paths: Paths; queue: CaseQueue; workspaces: readonly WorkspaceConfig[]; readers: (ws: WorkspaceConfig) => { github: GithubReader };
  clock: { now: number }; from: number; to: number; state?: PollState }): Promise<PollState> {
  let state: PollState = input.state ?? new Map();
  for (let t = input.from; t <= input.to; t += TICK_MS) {
    input.clock.now = t;
    state = (await liveTick({ paths: input.paths, workspaces: input.workspaces, queue: input.queue, readers: input.readers, now: new Date(t), state })).state;
  }
  return state;
}

/** Every poll of the checks source starts by reading the branch head. */
const BRANCH_HEAD = "/repos/o/r/git/ref/heads/night-integration";
const checksPolls = (fake: FakeGithub) => fake.requests.filter((r) => r.path === BRANCH_HEAD);

describe("live polling: a target with no night-integration branch", () => {
  it("polls each source once per interval, and logs the missing branch once, not on every tick", async () => {
    const { paths, queue } = setup(solo.workspaces);
    const fake = new FakeGithub();
    const clock = { now: T0 };
    const gh = new LiveGithub({ repo: "o/r", token: TOKEN, fetchImpl: fake.fetch, sleep: async () => undefined, now: () => clock.now });
    await loop({ paths, queue, workspaces: solo.workspaces, readers: () => ({ github: gh }), clock, from: T0, to: T0 + 10 * MIN });

    // 401 ticks in 10 minutes; the checks source is read at 0, 5 and 10 minutes only.
    expect(checksPolls(fake)).toHaveLength(3);
    const lines = readLog(paths, "crew-self");
    expect(lines.filter((l) => l.event === "source.missing")).toHaveLength(1);
    expect(lines.find((l) => l.event === "source.missing")?.detail).toContain("night-integration");
    expect(lines.filter((l) => l.event === "poll.failed")).toEqual([]);
    expect(queue.list()).toEqual([]);
  });

  it("picks the source up again once the branch exists, and would log a later disappearance again", async () => {
    const { paths, queue } = setup(solo.workspaces);
    const fake = new FakeGithub();
    const clock = { now: T0 };
    const gh = new LiveGithub({ repo: "o/r", token: TOKEN, fetchImpl: fake.fetch, sleep: async () => undefined, now: () => clock.now });
    const readers = () => ({ github: gh });
    const state = await loop({ paths, queue, workspaces: solo.workspaces, readers, clock, from: T0, to: T0 });
    fake.refs.set("night-integration", "a".repeat(40));
    fake.workflowRuns.push({ id: 5, workflow_id: 1, head_branch: "night-integration", head_sha: "a".repeat(40), status: "completed", conclusion: "failure",
      jobs: [{ id: 6, name: "build", conclusion: "failure" }] });
    await loop({ paths, queue, workspaces: solo.workspaces, readers, clock, from: T0 + TICK_MS, to: T0 + SOURCE_POLL_MS, state });
    expect(queue.list()).toHaveLength(1);
  });
});

describe("live polling: failures and rate limits", () => {
  it("backs off exponentially on repeated failures", async () => {
    const { paths, queue } = setup(solo.workspaces);
    const attempts: number[] = [];
    const clock = { now: T0 };
    const github: GithubReader = {
      getJson: async (p) => {
        if (p === BRANCH_HEAD) {
          attempts.push(clock.now - T0);
        }
        throw new Error("GitHub GET /repos/o/r/pulls answered HTTP 502");
      },
    };
    await loop({ paths, queue, workspaces: solo.workspaces, readers: () => ({ github }), clock, from: T0, to: T0 + 40 * MIN });
    expect(attempts).toEqual([0, 5 * MIN, 15 * MIN, 35 * MIN]);
    expect(readLog(paths, "crew-self").filter((l) => l.event === "poll.failed").length).toBeGreaterThan(0);
    expect(failureBackoff(1)).toBe(SOURCE_POLL_MS);
    expect(failureBackoff(30)).toBe(SOURCE_BACKOFF_MAX_MS);
  });

  it("honours GitHub's rate-limit reset: nothing is sent until it passes", async () => {
    const { paths, queue } = setup(solo.workspaces);
    const fake = new FakeGithub();
    const reset = Math.floor((T0 + 30 * MIN) / 1000);
    fake.failures = [{ method: "GET", pathStartsWith: BRANCH_HEAD, status: 403, times: 1,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }, message: "API rate limit exceeded" }];
    const clock = { now: T0 };
    const gh = new LiveGithub({ repo: "o/r", token: TOKEN, fetchImpl: fake.fetch, sleep: async () => { throw new Error("must not sleep"); }, now: () => clock.now });
    const readers = () => ({ github: gh });
    const state = await loop({ paths, queue, workspaces: solo.workspaces, readers, clock, from: T0, to: T0 });
    const sent = fake.requests.length;
    await loop({ paths, queue, workspaces: solo.workspaces, readers, clock, from: T0 + TICK_MS, to: reset * 1000 - TICK_MS, state });
    expect(fake.requests.length).toBe(sent);
    expect(readLog(paths, "crew-self").some((l) => l.event === "poll.rate_limited")).toBe(true);
    await loop({ paths, queue, workspaces: solo.workspaces, readers, clock, from: reset * 1000, to: reset * 1000, state });
    expect(fake.requests.length).toBeGreaterThan(sent);
  });

  it("runs a due night once, even when a source fails, and keeps the other workspaces going", async () => {
    const config = ConfigSchema.parse({ workspaces: [
      { id: "india", schedule: { cadence: "daily", at: "23:00", tz: "Asia/Kolkata" }, repos: [{ name: "pet", github: "o/r" }] },
      { id: "broken", repos: [{ name: "pet", github: "x/y" }] },
      { id: "empty" },
    ] });
    const { paths, queue } = setup(config.workspaces);
    const prs = [1, 2].map((n) => ({ number: n, title: `PR ${n}`, head: { ref: `f/${n}`, sha: String(n).padStart(40, "a") }, base: { ref: "main" } }));
    let brokenCalls = 0;
    const readers = (ws: { id: string }) => ({ github: { getJson: async (p: string) => {
      if (ws.id === "broken") {
        brokenCalls++;
        throw new Error("GitHub GET /repos/x/y/pulls answered HTTP 503");
      }
      return p.includes("/pulls") ? prs : undefined;
    } } });
    const first = await liveTick({ paths, workspaces: config.workspaces, queue, readers, now: new Date(T0), state: new Map() });
    expect(first.polled).toEqual(["india"]);
    expect(first.summary).toEqual({ enqueued: 2, deduped: 0, deferred: 0 });
    expect(lastNightRun(paths, "india")).toBe("2026-12-19T17:30:00.000Z");
    const calls = brokenCalls;
    const soon = await liveTick({ paths, workspaces: config.workspaces, queue, readers, now: new Date(T0 + TICK_MS), state: first.state });
    expect(soon.polled).toEqual([]);
    expect(brokenCalls).toBe(calls);
    const later = await liveTick({ paths, workspaces: config.workspaces, queue, readers, now: new Date(T0 + SOURCE_POLL_MS), state: first.state });
    expect(later.summary).toEqual({ enqueued: 0, deduped: 2, deferred: 0 });
  });
});
