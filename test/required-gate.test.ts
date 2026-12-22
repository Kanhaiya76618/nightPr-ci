import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { caseFromFixture, fixtureDir, loadFixture } from "../src/replay/fixture.js";
import { replayPorts } from "../src/replay/ports.js";
import { buildReport } from "../src/report/report.js";
import type { CasePorts } from "../src/stages/context.js";
import { applyLine, getCase, openReadModel } from "../src/store/read-model.js";
import { ReplayGithub, readEffects } from "../src/tools/replay-github.js";
import { runCase, type RunCaseDeps } from "../src/workflow/run-case.js";
import { readLog } from "./helpers.js";

const WS = "petclinic-team";
const REPO = "petclinic-night";
const journals: SqliteOmegaDurableTaskJournalStore[] = [];
afterEach(() => {
  journals.splice(0).forEach((j) => j.close());
});

const sonarDown: Partial<CasePorts> = { sonarCheck: async () => ({ status: "skipped", newIssues: [], reason: "MCP server down" }) };
const cloudDown: Partial<CasePorts> = { cloudGate: async () => ({ status: "timed_out", reason: "no analysis within 900 s", failedConditions: [] }) };

async function run(sonarGate: RunCaseDeps["sonarGate"], over: Partial<CasePorts>) {
  const fixture = loadFixture(fixtureDir(WS, REPO));
  const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-gate-")));
  const base = replayPorts(fixture);
  const runFixer = vi.fn(base.runFixer);
  const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
  journals.push(journal);
  const payload = caseFromFixture(WS, REPO, fixture, new Date());
  const github = new ReplayGithub({ file: paths.replayGithub(WS), workspaceId: WS });
  await runCase(payload, {
    paths, journal, github, log: new NightLog(paths, WS), fixture, ports: { ...base, ...over, runFixer }, ...(sonarGate === undefined ? {} : { sonarGate }),
  });
  const lines = readLog(paths, WS);
  const db = openReadModel(paths);
  lines.forEach((l) => applyLine(db, l));
  const row = getCase(db, WS, payload.caseId);
  db.close();
  return {
    runFixer, row, effects: readEffects(paths.replayGithub(WS)).map((e) => e.kind),
    verify: lines.find((l) => l.event === "stage.finished" && l.stage === "verify")?.detail,
    needsPerson: lines.filter((l) => l.event === "case.needs_person").map((l) => l.detail),
    delivered: lines.find((l) => l.event === "narrate" && l.stage === "deliver")?.why,
    report: buildReport({ workspaceId: WS, night: payload.night, lines, budgetUsd: 5, duplicates: 0 }),
  };
}

describe("sonar gate: required", () => {
  it.each([
    ["the local check", sonarDown, "sonar_check is required but was skipped: MCP server down"],
    ["the cloud gate", cloudDown, "cloud_gate is required but was skipped: no analysis within 900 s"],
  ])("parks the case in Needs you with the reason when %s is skipped, and asks Tirion for nothing", async (_name, over, reason) => {
    const r = await run("required", over);
    expect(r.verify).toBe("needs_person");
    expect(r.runFixer).toHaveBeenCalledTimes(1);
    expect(r.effects).toContain("pr");
    expect(r.effects).not.toContain("merge");
    expect(r.needsPerson).toEqual([reason]);
    expect(r.row).toMatchObject({ status: "needs_person", needsYou: reason });
    expect(r.report).toMatch(/Needs you\n.*is required but was skipped/);
  });

  it("is the default when nothing says advisory", async () => {
    expect((await run(undefined, sonarDown)).verify).toBe("needs_person");
  });
});

describe("a retry that fails before its push", () => {
  it("still parks on the PR the first attempt opened, and never says there is none", async () => {
    let testRuns = 0;
    const r = await run("required", {
      cloudGate: async () => ({ status: "failed", reason: "new_coverage", failedConditions: [] }),
      runVerifyTests: async () => (++testRuns <= 3
        ? { exitCode: 0, failingTests: [], durationMs: 1, timedOut: false }
        : { exitCode: 1, failingTests: ["OwnerTests.a"], durationMs: 1, timedOut: false }),
    });
    expect(r.delivered).toMatch(/^PR #1 stays a draft .*tests_x3 failed: 0 of 3 runs passed/);
    expect(r.effects).toEqual(["push", "pr", "pr-body", "comment", "label"]);
  });
});

describe("sonar gate: advisory", () => {
  it("only records a skipped local check: the fix is promoted and merged", async () => {
    const r = await run("advisory", sonarDown);
    expect(r.verify).toBe("done");
    expect(r.effects).toContain("merge");
    expect(r.needsPerson).toEqual([]);
  });

  it("records a skipped cloud gate without failing Verify, but the merge itself still needs that gate", async () => {
    const r = await run("advisory", cloudDown);
    expect(r.verify).toBe("done");
    expect(r.effects).not.toContain("merge");
    expect(r.delivered).toContain("stays a draft (promotion: promote)");
    expect(r.delivered).toContain("no analysis within 900 s");
  });

  it("never turns a failed gate into a pass", async () => {
    for (const over of [
      { sonarCheck: async () => ({ status: "failed" as const, newIssues: [], reason: "java:S1" }) },
      { cloudGate: async () => ({ status: "failed" as const, reason: "ERROR", failedConditions: [] }) },
    ]) {
      const r = await run("advisory", over);
      expect(r.verify).toBe("needs_person");
      expect(r.effects).not.toContain("merge");
    }
  });
});
