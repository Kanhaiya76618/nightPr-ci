import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BrowserSlots, pickNext } from "../src/witness/slots.js";

const file = (): string => path.join(mkdtempSync(path.join(tmpdir(), "nc-slots-")), "browser-slots.sqlite");

describe("browserSlots fairness (pure choice)", () => {
  it("serves the workspace with the fewest slots per weight first, then the oldest waiter", () => {
    const waiters = [
      { id: "a1", workspaceId: "a", weight: 1, since: 1 },
      { id: "a2", workspaceId: "a", weight: 1, since: 2 },
      { id: "b1", workspaceId: "b", weight: 1, since: 3 },
    ];
    expect(pickNext(waiters, [])).toBe("a1");
    expect(pickNext(waiters, [{ workspaceId: "a" }])).toBe("b1");
    expect(pickNext(waiters, [{ workspaceId: "a" }, { workspaceId: "b" }])).toBe("a1");
    // b weighs 3: it may hold three slots for each one a holds.
    const weighted = [{ id: "a1", workspaceId: "a", weight: 1, since: 1 }, { id: "b1", workspaceId: "b", weight: 3, since: 2 }];
    expect(pickNext(weighted, [{ workspaceId: "a" }, { workspaceId: "b" }, { workspaceId: "b" }])).toBe("b1");
    expect(pickNext([], [])).toBeUndefined();
  });
});

describe("BrowserSlots (host-wide, SQLite, shared by every process)", () => {
  it("never grants more than the limit, across separate handles on the same file", () => {
    const f = file();
    let now = 1_000;
    const handles = ["w1", "w2", "w3"].map(() => new BrowserSlots({ file: f, limit: 2, now: () => now }));
    const granted = ["x1", "x2", "x3", "x4"].map((id, i) => handles[i % 3]!.tryAcquire({ id, workspaceId: "a", weight: 1 }));
    expect(granted.filter(Boolean)).toHaveLength(2);
    expect(handles[0]!.held()).toHaveLength(2);
    handles[0]!.release("x1");
    now += 10;
    expect(handles[2]!.tryAcquire({ id: "x3", workspaceId: "a", weight: 1 })).toBe(true);
    expect(handles[1]!.tryAcquire({ id: "x4", workspaceId: "a", weight: 1 })).toBe(false);
    handles.forEach((h) => h.close());
  });

  it("a workspace with many journeys can't starve another: the small one gets the next free slot", () => {
    const f = file();
    let now = 0;
    const slots = new BrowserSlots({ file: f, limit: 2, now: () => now });
    const big = Array.from({ length: 6 }, (_, i) => ({ id: `big-${i}`, workspaceId: "big", weight: 1 }));
    for (const w of big) {
      now++;
      slots.tryAcquire(w);
    }
    now++;
    expect(slots.tryAcquire({ id: "small-0", workspaceId: "small", weight: 1 })).toBe(false);
    slots.release("big-0");
    now++;
    // big-2 waited longer, but big already holds a slot and small holds none.
    expect(slots.tryAcquire(big[2]!)).toBe(false);
    expect(slots.tryAcquire({ id: "small-0", workspaceId: "small", weight: 1 })).toBe(true);
    expect(slots.held().map((h) => h.workspaceId).sort((a, b) => a.localeCompare(b))).toEqual(["big", "small"]);
    slots.close();
  });

  it("frees the slot of a holder that died (its lease expired)", () => {
    const f = file();
    let now = 0;
    const slots = new BrowserSlots({ file: f, limit: 1, leaseMs: 1_000, now: () => now });
    expect(slots.tryAcquire({ id: "dead", workspaceId: "a", weight: 1 })).toBe(true);
    expect(slots.tryAcquire({ id: "next", workspaceId: "b", weight: 1 })).toBe(false);
    now = 1_001;
    expect(slots.tryAcquire({ id: "next", workspaceId: "b", weight: 1 })).toBe(true);
    slots.close();
  });

  it("acquire waits for a slot and hands back a release; renew keeps a live lease", async () => {
    const f = file();
    let now = 0;
    const slots = new BrowserSlots({ file: f, limit: 1, leaseMs: 1_000, now: () => now });
    const first = await slots.acquire({ id: "one", workspaceId: "a", weight: 1 }, async () => undefined);
    let waited = 0;
    const second = slots.acquire({ id: "two", workspaceId: "a", weight: 1 }, async () => {
      waited++;
      now += 400;
      if (waited === 2) {
        slots.renew("one");
      }
      if (waited === 4) {
        first();
      }
    });
    await (await second)();
    expect(waited).toBe(4);
    expect(slots.held()).toEqual([]);
    slots.close();
  });
});
