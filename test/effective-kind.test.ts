import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { effectiveKind, isReportOnly, kindChange } from "../src/investigate/effective-kind.js";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { buildReport } from "../src/report/report.js";
import { caseFromFixture, fixtureDir, loadFixture, type ReplayFixture } from "../src/replay/fixture.js";
import { replayPorts } from "../src/replay/ports.js";
import type { CaseKind } from "../src/schemas/case.js";
import type { CaseContext } from "../src/stages/context.js";
import { change } from "../src/stages/stages.js";
import { applyLine, getCase, openReadModel } from "../src/store/read-model.js";
import { ReplayGithub } from "../src/tools/replay-github.js";
import { runCase } from "../src/workflow/run-case.js";
import { readLog } from "./helpers.js";

const WS = "petclinic-team";
const REPO = "petclinic-night";
const journals: SqliteOmegaDurableTaskJournalStore[] = [];
afterEach(() => {
  journals.splice(0).forEach((j) => j.close());
});

describe("the effective kind", () => {
  it("is the Detective's classification only for a case opened as unknown, and never for a quarantined one", () => {
    expect(effectiveKind("unknown", "test_failure", false)).toBe("test_failure");
    expect(effectiveKind("unknown", "infra_error", false)).toBe("infra_error");
    expect(effectiveKind("compile_error", "test_failure", false)).toBe("compile_error");
    expect(effectiveKind("unknown", "test_failure", true)).toBe("unknown");
    expect(effectiveKind("unknown", "not-a-kind", false)).toBe("unknown");
    expect(effectiveKind("unknown", undefined, false)).toBe("unknown");
    expect(kindChange("unknown", "test_failure")).toBe("kind: unknown -> test_failure (from the Detective)");
  });

  it("keeps report-only kinds report-only", () => {
    const reportOnly: CaseKind[] = ["flaky_test", "infra_error", "pr_review", "repo_hunt", "security_alert", "unknown"];
    expect(reportOnly.every(isReportOnly)).toBe(true);
    expect((["test_failure", "compile_error", "dependency_break", "sonar_issue", "repo_bug"] as CaseKind[]).some(isReportOnly)).toBe(false);
  });
});

/** The recorded petclinic case, opened as `unknown` (as the Watchman opens CI-red cases), with the Detective's answer set. */
function unknownCase(classification: CaseKind): { fixture: ReplayFixture; paths: Paths } {
  const recorded = loadFixture(fixtureDir(WS, REPO));
  const fixture: ReplayFixture = {
    ...recorded,
    case: { ...recorded.case, kind: "unknown", signature: { ...recorded.case.signature, summary: "CI red on main: build" } },
    detective: { ...recorded.detective, classification },
  };
  return { fixture, paths: new Paths(mkdtempSync(path.join(tmpdir(), "nc-kind-"))) };
}

async function run(classification: CaseKind) {
  const { fixture, paths } = unknownCase(classification);
  const payload = caseFromFixture(WS, REPO, fixture, new Date());
  const runFixer = vi.fn(replayPorts(fixture).runFixer);
  const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
  journals.push(journal);
  const github = new ReplayGithub({ file: paths.replayGithub(WS), workspaceId: WS, latencyMs: 0 });
  const outcome = await runCase(payload, { paths, journal, github, log: new NightLog(paths, WS), fixture, ports: { ...replayPorts(fixture), runFixer } });
  return { outcome, runFixer, lines: readLog(paths, WS), payload };
}

describe("a case opened as unknown", () => {
  it("goes to the Fixer when the Detective classifies it test_failure, and journals the kind change once", async () => {
    const { outcome, runFixer, lines, payload } = await run("test_failure");
    expect(outcome.status).toBe("succeeded");
    expect(runFixer).toHaveBeenCalledTimes(1);
    expect(runFixer.mock.calls[0]?.[0]).toContain("test_failure");
    const changes = lines.filter((l) => l.event === "case.kind_changed");
    expect(changes.map((l) => l.detail)).toEqual(["kind: unknown -> test_failure (from the Detective)"]);
    expect(lines.find((l) => l.event === "stage.finished" && l.stage === "change")?.detail).toBe("done");

    const db = openReadModel(new Paths(mkdtempSync(path.join(tmpdir(), "nc-kind-rm-"))));
    lines.forEach((l) => applyLine(db, l));
    expect(getCase(db, WS, payload.caseId)).toMatchObject({ kind: "unknown", classifiedAs: "test_failure" });
    db.close();
    const report = buildReport({ workspaceId: WS, night: payload.night, lines, budgetUsd: 5, duplicates: 0 });
    expect(report).toContain("kind: unknown -> test_failure (from the Detective)");
  });

  it("stays report-only when the Detective classifies it infra_error", async () => {
    const { runFixer, lines } = await run("infra_error");
    expect(runFixer).not.toHaveBeenCalled();
    expect(lines.find((l) => l.event === "stage.finished" && l.stage === "change")?.detail).toBe("skipped");
    expect(lines.filter((l) => l.event === "case.kind_changed").map((l) => l.detail)).toEqual(["kind: unknown -> infra_error (from the Detective)"]);
    expect(lines.find((l) => l.event === "narrate" && l.stage === "deliver")?.why).toBe("report-only case (kind infra_error)");
  });

  it("never reaches the Fixer when quarantined, whatever the Detective says", async () => {
    const { fixture } = unknownCase("test_failure");
    const payload = caseFromFixture(WS, REPO, fixture, new Date());
    const runFixer = vi.fn();
    const ctx = { payload, ports: { ...replayPorts(fixture), runFixer } } as unknown as CaseContext;
    const diagnosis = JSON.stringify(fixture.detective);
    const out = await change(ctx, { verdict: "quarantine", kind: "test_failure", diagnosis, outcome: "failed" });
    expect(out).toMatchObject({ status: "skipped" });
    expect(runFixer).not.toHaveBeenCalled();
  });
});
