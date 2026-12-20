import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWorkQueue } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { findingId, type Finding, type Lead } from "../src/hunt/finding.js";
import { enqueueFindingsStep } from "../src/hunt/repo-hunt.js";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { CaseQueue } from "../src/queue/case-queue.js";
import { liveTick } from "../src/schedule/live-tick.js";
import { enqueueCandidates, type CaseCandidate } from "../src/schedule/sources.js";
import { ConfigSchema } from "../src/schemas/config.js";

const config = ConfigSchema.parse({ workspaces: [
  { id: "india", schedule: { cadence: "daily", at: "23:00", tz: "Asia/Kolkata" }, repos: [
    { name: "pet", github: "o/r", hunt: { repo: { maxCandidates: 5 } } },
    { name: "quiet", github: "o/q" },
  ] },
] });
const T0 = Date.parse("2026-12-19T18:00:00Z");

function setup() {
  const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-hunt-trigger-")));
  const queue = new CaseQueue({ workspaces: config.workspaces, queue: createWorkQueue({ tenantWeights: { india: 1 } }) });
  return { paths, queue };
}

const readers = () => ({ github: { getJson: async () => undefined } });
const kinds = (queue: CaseQueue) => queue.list().map((i) => (i.payload as { kind: string; repo: string }).kind);

describe("the nightly repo hunt trigger", () => {
  it("queues one repo_hunt case per night for repos with a hunt block, and none on later ticks", async () => {
    const { paths, queue } = setup();
    const first = await liveTick({ paths, workspaces: config.workspaces, queue, readers, now: new Date(T0), state: new Map() });
    expect(kinds(queue)).toEqual(["repo_hunt"]);
    expect((queue.list()[0]?.payload as { repo: string; target: { ref: string } })).toMatchObject({ repo: "pet", target: { ref: "@default" } });
    await liveTick({ paths, workspaces: config.workspaces, queue, readers, now: new Date(T0 + 60_000), state: first.state });
    expect(kinds(queue)).toEqual(["repo_hunt"]);
    await liveTick({ paths, workspaces: config.workspaces, queue, readers, now: new Date(T0 + 24 * 3_600_000), state: first.state });
    expect(kinds(queue)).toEqual(["repo_hunt", "repo_hunt"]);
  });
});

const lead = (file: string): Lead => ({
  source: "sonar_issue", rule: "java:S2259", file, line: 3, snippet: `${file} pets`, claim: "pets can be null", predicted: "NullPointerException", lessonPrs: [],
});
const finding = (file: string, status: Finding["status"]): Finding => ({ id: findingId(lead(file)), lead: lead(file), status, reason: "r", failingOutput: "" });

describe("a repo_hunt case delivers its confirmed findings as repo_bug cases", () => {
  it("enqueues confirmed findings only, and a rerun adds nothing (dedup by fingerprint)", async () => {
    const { paths, queue } = setup();
    const log = new NightLog(paths, "india");
    const enqueue = (c: readonly CaseCandidate[]) => enqueueCandidates(queue, log, c, new Date(T0));
    const findings = [finding("src/main/java/Owner.java", "confirmed"), finding("src/main/java/Vet.java", "suspected")];
    const step = enqueueFindingsStep(enqueue, "india", "pet", findings);
    expect(await step.run({ idempotencyKey: "k", prior: {} })).toEqual({ enqueued: 1, deduped: 0, suspected: 1 });
    expect(await step.run({ idempotencyKey: "k", prior: {} })).toMatchObject({ enqueued: 0, deduped: 1, idempotentSkip: true });
    expect(kinds(queue)).toEqual(["repo_bug"]);
  });
});
