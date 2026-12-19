import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { nightBisect, type BisectCommit } from "../src/investigate/bisect.js";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import type { CaseContext } from "../src/stages/context.js";
import { readLog } from "./helpers.js";

const WS = "team-a";

function context(journal = new InMemoryOmegaDurableTaskJournalStore()) {
  const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-bisect-")));
  const ctx = {
    payload: { caseId: "0123456789ab", workspaceId: WS, repo: "repo", kind: "test_failure", title: "t", night: "2026-12-19" },
    journal,
    log: new NightLog(paths, WS),
    resumed: false,
  } as unknown as CaseContext;
  return { ctx, paths, journal };
}

const commits: BisectCommit[] = Array.from({ length: 10 }, (_, i) => ({
  sha: `c${i}`.padEnd(40, "0"), author: "dev", message: `commit ${i}`, files: [`F${i}.java`],
}));

function prober(firstBad: number) {
  const calls: string[] = [];
  const probe = async (sha: string): Promise<"good" | "bad"> => {
    calls.push(sha);
    return commits.findIndex((c) => c.sha === sha) >= firstBad ? "bad" : "good";
  };
  return { calls, probe };
}

describe("nightBisect", () => {
  it("finds the first bad commit in log2(n) probes", async () => {
    const { ctx } = context();
    const { calls, probe } = prober(6);
    const result = await nightBisect(ctx, { commits, maxProbes: 12 }, probe);
    expect(result.culprit?.sha).toBe(commits[6]?.sha);
    expect(result.probes.length).toBe(calls.length);
    expect(calls.length).toBeLessThanOrEqual(4);
    expect(result.exhausted).toBe(false);
  });

  it("names the oldest commit when it is the culprit, and the only commit without probing", async () => {
    expect((await nightBisect(context().ctx, { commits, maxProbes: 12 }, prober(0).probe)).culprit?.sha).toBe(commits[0]?.sha);
    const one = prober(0);
    const single = await nightBisect(context().ctx, { commits: commits.slice(0, 1), maxProbes: 12 }, one.probe);
    expect(single.culprit?.sha).toBe(commits[0]?.sha);
    expect(one.calls).toEqual([]);
  });

  it("stops at the probe budget without a culprit", async () => {
    const result = await nightBisect(context().ctx, { commits, maxProbes: 1 }, prober(6).probe);
    expect(result.culprit).toBeUndefined();
    expect(result.exhausted).toBe(true);
    expect(result.probes).toHaveLength(1);
  });

  it("has nothing to do without commits", async () => {
    expect(await nightBisect(context().ctx, { commits: [], maxProbes: 12 }, prober(0).probe)).toEqual({ probes: [], exhausted: false });
  });

  it("replays finished probes from the journal after a restart (one activity per probe)", async () => {
    const { ctx, journal, paths } = context();
    const first = prober(6);
    await nightBisect(ctx, { commits, maxProbes: 12 }, first.probe);
    const again = prober(6);
    const result = await nightBisect({ ...ctx, resumed: true }, { commits, maxProbes: 12 }, again.probe);
    expect(again.calls).toEqual([]);
    expect(result.culprit?.sha).toBe(commits[6]?.sha);
    const steps = (await journal.list({ status: "succeeded" })).map((r) => [r.stepId, r.epochId]);
    expect(steps).toEqual(first.calls.map((_, i) => [`bisect-probe-${i + 1}`, `probe-${i + 1}`]));
    expect(readLog(paths, WS).filter((l) => l.event === "step.replayed")).toHaveLength(first.calls.length);
  });
});
