import { describe, expect, it } from "vitest";
import { candidatePayload, pollSource } from "../src/schedule/sources.js";
import { ConfigSchema } from "../src/schemas/config.js";
import { LiveGithub } from "../src/tools/github-live.js";
import { FakeGithub, type FakeRun } from "./fake-github.js";

/** The live case's commit and id: its fingerprint was first computed from the check-runs API. */
const HEAD = "a4a22c531d82261ea20866b17783dc1467c88694";
const LIVE_CASE = "0420a10596f5";
const OLD = "b".repeat(40);
const BRANCH = "night-integration";
const TOKEN = "github_pat_CITOKEN0123456789abcdefghijk";
const repo = ConfigSchema.parse({ workspaces: [{ id: "petclinic-team", repos: [{ name: "petclinic-night", github: "o/r" }] }] }).workspaces[0]!.repos[0]!;

function setup(runs: FakeRun[] = []) {
  const fake = new FakeGithub();
  fake.refs.set(BRANCH, HEAD);
  fake.workflowRuns.push(...runs);
  const github = new LiveGithub({ repo: "o/r", token: TOKEN, fetchImpl: fake.fetch, sleep: async () => undefined });
  return { fake, poll: () => pollSource({ workspaceId: "petclinic-team", repo, github }, "checks") };
}

const job = (id: number, name: string, conclusion: string) => ({ id, name, conclusion, html_url: `https://github.com/o/r/actions/runs/1/job/${id}` });
const run = (over: Partial<FakeRun> = {}): FakeRun => ({
  id: 10, workflow_id: 1, head_branch: BRANCH, head_sha: HEAD, status: "completed", conclusion: "failure", jobs: [job(77, "sonar", "failure")], ...over,
});

describe("CI from GitHub Actions", () => {
  it("opens the same case as the check-runs API did: 0420a10596f5 is still recognised", async () => {
    const { fake, poll } = setup([run({ jobs: [job(76, "lint", "success"), job(77, "sonar", "failure")] })]);
    const [candidate] = (await poll()).candidates;
    expect(candidate).toMatchObject({
      kind: "unknown", title: "CI red on night-integration: sonar", signature: { summary: `ci:${BRANCH}:${HEAD}:sonar` },
      target: { ref: BRANCH, sha: HEAD, ciRunId: 77, ciRunUrl: "https://github.com/o/r/actions/runs/1/job/77" },
    });
    expect(candidatePayload(candidate!, new Date("2026-12-21T12:00:00Z")).caseId).toBe(LIVE_CASE);
    const paths = fake.requests.map((r) => r.path);
    expect(paths).toContain("/repos/o/r/actions/runs?branch=night-integration&per_page=5");
    expect(paths.some((p) => p.includes("check-runs"))).toBe(false);
  });

  it("reads the latest completed run of the branch head only", async () => {
    const rerunGreen = setup([run({ id: 11, conclusion: "success", jobs: [job(80, "sonar", "success")] }), run()]);
    expect((await rerunGreen.poll()).candidates).toEqual([]);
    const olderCommit = setup([run({ id: 12, conclusion: "success", jobs: [] }), run({ id: 9, head_sha: OLD })]);
    expect((await olderCommit.poll()).candidates).toEqual([]);
    const running = setup([run({ id: 13, status: "in_progress", conclusion: null, jobs: [] })]);
    running.fake.statuses.set(HEAD, [{ context: "ext", state: "failure" }]);
    expect((await running.poll()).candidates).toEqual([]);
  });

  it("a later green workflow does not hide another workflow's red run; job names are sorted and unique", async () => {
    const { poll } = setup([
      run({ id: 21, workflow_id: 2, conclusion: "success", jobs: [job(90, "docs", "success")] }),
      run({ id: 20, jobs: [job(77, "sonar", "failure"), job(78, "build", "timed_out"), job(79, "build", "failure")] }),
    ]);
    expect((await poll()).candidates[0]?.signature).toEqual({ summary: `ci:${BRANCH}:${HEAD}:build,sonar` });
  });
});

describe("CI from commit statuses, when Actions has nothing for the head", () => {
  it("uses the failed statuses when there is no run, or Actions is refused", async () => {
    for (const refused of [false, true]) {
      const { fake, poll } = setup();
      if (refused) {
        fake.denied.add("actions");
      }
      fake.statuses.set(HEAD, [{ context: "ci/build", state: "failure" }, { context: "ci/lint", state: "success" }]);
      const [candidate] = (await poll()).candidates;
      expect(candidate).toMatchObject({ title: "CI red on night-integration: ci/build", signature: { summary: `ci:${BRANCH}:${HEAD}:ci/build` } });
      expect(candidate?.target).toEqual({ ref: BRANCH, sha: HEAD });
    }
  });

  it("finds nothing when neither has a result yet", async () => {
    expect(await setup().poll()).toEqual({ candidates: [] });
  });

  it("names the missing permission instead of looking like a green or missing branch", async () => {
    const actions = setup();
    actions.fake.denied.add("actions");
    await expect(actions.poll()).rejects.toThrow("the GitHub token cannot read CI of o/r: it needs Actions: read");
    const both = setup([run()]);
    both.fake.denied.add("actions").add("statuses");
    await expect(both.poll()).rejects.toThrow("it needs Actions: read, Commit statuses: read");
  });

  it("says the branch is missing only when it is, and reads no CI then", async () => {
    const { fake, poll } = setup();
    fake.refs.delete(BRANCH);
    expect(await poll()).toEqual({ candidates: [], missing: "no night-integration branch on o/r" });
    expect(fake.requests).toHaveLength(1);
  });

  it("does not take a server error for a missing permission", async () => {
    const { fake, poll } = setup([run()]);
    fake.failures = [{ method: "GET", pathStartsWith: "/repos/o/r/actions/runs", status: 502, times: 99 }];
    await expect(poll()).rejects.toThrow("answered HTTP 502");
  });
});
