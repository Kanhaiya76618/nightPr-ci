import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWorkQueue } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { REPO_POLL_MS } from "../src/constants.js";
import { Paths } from "../src/paths.js";
import { CaseQueue } from "../src/queue/case-queue.js";
import { liveTick } from "../src/schedule/live-tick.js";
import { lastNightRun } from "../src/schedule/nightly.js";
import { ConfigSchema } from "../src/schemas/config.js";
import { readLog } from "./helpers.js";

const config = ConfigSchema.parse({ workspaces: [
  { id: "india", schedule: { cadence: "daily", at: "23:00", tz: "Asia/Kolkata" }, repos: [{ name: "pet", github: "o/r" }] },
  { id: "broken", repos: [{ name: "pet", github: "x/y" }] },
  { id: "empty" },
] });

const prs = (n: number) => Array.from({ length: n }, (_, i) => ({
  number: i + 1, title: `PR ${i + 1}`, head: { ref: `f/${i}`, sha: String(i).padStart(40, "a") }, base: { ref: "main" },
}));

function setup() {
  const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-tick-")));
  const queue = new CaseQueue({ workspaces: config.workspaces, queue: createWorkQueue({ tenantWeights: { india: 1, broken: 1, empty: 1 } }) });
  const readers = (ws: { id: string }) => ({
    github: { getJson: async (p: string) => {
      if (ws.id === "broken") {
        throw new Error("GitHub GET /repos/x/y/pulls answered HTTP 503");
      }
      return p.includes("/pulls") ? prs(2) : undefined;
    } },
  });
  return { paths, queue, readers };
}

describe("the live scheduler tick", () => {
  it("polls due and stale workspaces, enqueues once, remembers the night, and survives a failing poll", async () => {
    const { paths, queue, readers } = setup();
    const now = new Date("2026-12-19T18:00:00Z");
    const first = await liveTick({ paths, workspaces: config.workspaces, queue, readers, now, lastPoll: new Map() });
    expect(first.polled).toEqual(["india"]);
    expect(first.summary).toEqual({ enqueued: 2, deduped: 0, deferred: 0 });
    expect(lastNightRun(paths, "india")).toBe("2026-12-19T17:30:00.000Z");
    expect(readLog(paths, "broken").map((l) => l.event)).toContain("poll.failed");

    const soon = await liveTick({ paths, workspaces: config.workspaces, queue, readers, now: new Date(now.getTime() + 60_000), lastPoll: first.lastPoll });
    expect(soon.polled).toEqual([]);

    const later = await liveTick({ paths, workspaces: config.workspaces, queue, readers, now: new Date(now.getTime() + REPO_POLL_MS), lastPoll: first.lastPoll });
    expect(later.summary).toEqual({ enqueued: 0, deduped: 2, deferred: 0 });
    expect(queue.list()).toHaveLength(2);
  });
});
