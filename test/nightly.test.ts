import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWorkQueue } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { Paths } from "../src/paths.js";
import { CaseQueue } from "../src/queue/case-queue.js";
import { dueWorkspaces, interleave, lastDueAt, markNightRun, nightDue } from "../src/schedule/nightly.js";
import { ConfigSchema } from "../src/schemas/config.js";

const daily = (tz: string, at = "23:00") => ({ cadence: "daily" as const, at, tz });

describe("the night's due time, in the workspace's time zone", () => {
  it("23:00 in Asia/Kolkata is 17:30 UTC", () => {
    expect(lastDueAt("23:00", "Asia/Kolkata", new Date("2026-12-19T17:31:00Z")).toISOString()).toBe("2026-12-19T17:30:00.000Z");
    expect(lastDueAt("23:00", "Asia/Kolkata", new Date("2026-12-19T17:29:00Z")).toISOString()).toBe("2026-12-18T17:30:00.000Z");
  });

  it("follows daylight saving time", () => {
    expect(lastDueAt("02:30", "America/New_York", new Date("2026-07-01T12:00:00Z")).toISOString()).toBe("2026-07-01T06:30:00.000Z");
    expect(lastDueAt("02:30", "America/New_York", new Date("2026-12-01T12:00:00Z")).toISOString()).toBe("2026-12-01T07:30:00.000Z");
  });

  it("is due once per night: a second tick, or a cron firing twice, names the same night", () => {
    const now = new Date("2026-12-19T18:00:00Z");
    const first = nightDue(daily("Asia/Kolkata"), now, undefined);
    expect(first).toEqual({ due: true, dueAt: "2026-12-19T17:30:00.000Z" });
    expect(nightDue(daily("Asia/Kolkata"), new Date("2026-12-19T19:00:00Z"), first.dueAt).due).toBe(false);
    expect(nightDue(daily("Asia/Kolkata"), new Date("2026-12-20T17:31:00Z"), first.dueAt)).toEqual({ due: true, dueAt: "2026-12-20T17:30:00.000Z" });
    expect(nightDue({ cadence: "manual", at: "23:00", tz: "Asia/Kolkata" }, now, undefined).due).toBe(false);
  });

  it("rejects an unknown time zone with a plain message", () => {
    expect(() => lastDueAt("23:00", "Mars/Olympus", new Date())).toThrow(/unknown time zone Mars\/Olympus/);
  });

  it("lists due workspaces, and remembers a night once it ran", () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-night-")));
    const config = ConfigSchema.parse({ workspaces: [
      { id: "india", schedule: daily("Asia/Kolkata") }, { id: "nyc", schedule: daily("America/New_York") }, { id: "none" },
    ] });
    const now = new Date("2026-12-19T18:00:00Z");
    expect(dueWorkspaces(paths, config.workspaces, now).map((d) => d.workspaceId)).toEqual(["india", "nyc"]);
    markNightRun(paths, "india", "2026-12-19T17:30:00.000Z");
    expect(dueWorkspaces(paths, config.workspaces, now).map((d) => d.workspaceId)).toEqual(["nyc"]);
  });
});

describe("schedule fairness across workspaces", () => {
  it("interleaves each workspace's cases round-robin, rotating who goes first each night", () => {
    const groups = [{ workspaceId: "a", items: ["a1", "a2", "a3", "a4"] }, { workspaceId: "b", items: ["b1"] }, { workspaceId: "c", items: ["c1", "c2"] }];
    expect(interleave(groups, 0)).toEqual(["a1", "b1", "c1", "a2", "c2", "a3", "a4"]);
    expect(interleave(groups, 1)).toEqual(["b1", "c1", "a1", "c2", "a2", "a3", "a4"]);
    expect(interleave([], 3)).toEqual([]);
  });

  it("a workspace due with many cases can't starve another due at the same time", () => {
    const now = 1_000;
    const queue = new CaseQueue({ workspaces: [{ id: "big", weight: 1, maxConcurrentCases: 8 }, { id: "small", weight: 1, maxConcurrentCases: 8 }],
      queue: createWorkQueue({ tenantWeights: { big: 1, small: 1 }, now: () => now }), now: () => now });
    const make = (ws: string, n: number) => ({ caseId: n.toString(16).padStart(12, "0"), workspaceId: ws, repo: "r", kind: "sonar_issue" as const, title: `${ws}-${n}`, night: "2026-12-19" });
    const big = Array.from({ length: 6 }, (_, i) => make("big", i + 1));
    const small = Array.from({ length: 2 }, (_, i) => make("small", 100 + i));
    for (const p of interleave([{ workspaceId: "big", items: big }, { workspaceId: "small", items: small }], 0)) {
      queue.enqueue(p);
    }
    const order = [1, 2, 3, 4].map((i) => queue.leaseNext(`h-w${i}`)?.payload.workspaceId);
    expect(order.filter((w) => w === "small")).toHaveLength(2);
  });
});
