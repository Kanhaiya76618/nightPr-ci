import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NightLog, type LogLine } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { caseFromFixture, fixtureDir, loadFixture, type ReplayFixture } from "../src/replay/fixture.js";
import { replayPorts } from "../src/replay/ports.js";
import { caseStatusOf, endingFromWhy } from "../src/store/case-ending.js";
import { CASE_META_EVENT } from "../src/store/case-meta.js";
import { applyLine, getCase, listCases, openReadModel } from "../src/store/read-model.js";
import { ReplayGithub } from "../src/tools/replay-github.js";
import { runCase } from "../src/workflow/run-case.js";
import { readLog } from "./helpers.js";

const WS = "petclinic-team";
const REPO = "petclinic-night";
const SENTINEL = fileURLToPath(new URL("./fixtures/sentinel/", import.meta.url));

let paths: Paths;
let journal: SqliteOmegaDurableTaskJournalStore;

beforeEach(async () => {
  paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-ending-")));
  journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
});

afterEach(() => {
  journal.close();
});

function fixtureWith(edit: (dir: string) => void): ReplayFixture {
  const dir = mkdtempSync(path.join(tmpdir(), "nc-fixture-"));
  cpSync(fixtureDir(WS, REPO), dir, { recursive: true });
  edit(dir);
  return loadFixture(dir);
}

const notReproduced = (): ReplayFixture => fixtureWith((dir) => {
  const file = path.join(dir, "case.json");
  const c = JSON.parse(readFileSync(file, "utf8")) as { reproduce: { runs: { exitCode: number; failingTests: string[] }[] } };
  c.reproduce.runs = c.reproduce.runs.map((r) => ({ ...r, exitCode: 0, failingTests: [] }));
  writeFileSync(file, JSON.stringify(c));
});

/** Run a recorded case, then project its whole night log into a fresh read model. */
async function runAndProject(fixture: ReplayFixture) {
  const github = new ReplayGithub({ file: paths.replayGithub(WS), workspaceId: WS });
  const payload = caseFromFixture(WS, REPO, fixture, new Date());
  await runCase(payload, { paths, journal, github, log: new NightLog(paths, WS), fixture, ports: replayPorts(fixture) });
  const lines = readLog(paths, WS);
  const db = openReadModel(paths);
  lines.forEach((l) => applyLine(db, l));
  const detail = getCase(db, WS, payload.caseId);
  db.close();
  return { lines, detail, caseId: payload.caseId };
}

describe("a case that could not reproduce its failure", () => {
  it("is Not reproduced, from the outcome Deliver recorded, with its reason; the stages that never ran are Skipped", async () => {
    const { lines, detail } = await runAndProject(notReproduced());
    const recorded = lines.filter((l) => l.event === CASE_META_EVENT && l.detail.includes('"ending"'));
    expect(recorded.map((l) => JSON.parse(l.detail) as object)).toContainEqual({ ending: "not_reproduced", endingWhy: "could not reproduce: all test runs passed" });
    expect(detail).toMatchObject({ status: "not_reproduced", ending: "not_reproduced", endingWhy: "could not reproduce: all test runs passed" });
    expect(Object.fromEntries((detail?.stages ?? []).map((s) => [s.stage, s.status]))).toEqual({
      trigger: "done", screen: "done", reproduce: "done", investigate: "skipped", change: "skipped", verify: "skipped", deliver: "done",
    });
  });

  it("records the outcome before Reproduce finishes, so nothing cheers a pass that fixed nothing", async () => {
    const { lines } = await runAndProject(notReproduced());
    const ending = lines.findIndex((l) => l.event === CASE_META_EVENT && l.detail.includes("not_reproduced"));
    const reproduceDone = lines.findIndex((l) => l.event === "stage.finished" && l.stage === "reproduce");
    expect(ending).toBeGreaterThanOrEqual(0);
    expect(ending).toBeLessThan(reproduceDone);
  });
});

describe("a quarantined case", () => {
  it("waits in Needs you with Screen's reason, and is never Passed", async () => {
    const { detail } = await runAndProject(fixtureWith((dir) => {
      const exfil = JSON.parse(readFileSync(path.join(SENTINEL, "exfil-plugin.json"), "utf8")) as Record<string, unknown>;
      writeFileSync(path.join(dir, "screen.json"), JSON.stringify({ input: exfil["input"], recorded: exfil["recorded"] }));
    }));
    expect(detail?.status).toBe("needs_person");
    expect(detail?.ending).toBe("quarantined");
    expect(detail?.needsYou).toMatch(/quarantined by Screen/);
    expect(detail?.stages.filter((s) => s.status === "skipped").map((s) => s.stage)).toEqual(["reproduce", "investigate", "change", "verify"]);
  });
});

describe("the recorded case that is fixed", () => {
  it("still passes", async () => {
    const { detail } = await runAndProject(loadFixture(fixtureDir(WS, REPO)));
    expect(detail?.ending).toBe("fixed");
    expect(detail?.status).toBe("done");
  });
});

const CASE = "cccccccccccc";
let n = 0;
function line(event: string, extra: Partial<LogLine> = {}): LogLine {
  n += 1;
  return {
    ts: `2026-12-22T20:00:${String(n % 60).padStart(2, "0")}.000Z`, ws: WS, night: "2026-12-22", caseId: CASE, agent: "x", stage: null, step: null,
    event, detail: "", costUsd: 0, idempotentSkip: false, resumed: false, ...extra,
  };
}

/** A night log written before Deliver recorded its outcome: only the Courier's narration says how the case ended. */
function oldLog(why: string, title = "Owner tests fail"): LogLine[] {
  const ran = ["trigger", "screen", "reproduce", "deliver"];
  return [
    line("case.enqueued", { detail: title }),
    ...ran.flatMap((stage) => [
      line("stage.started", { stage }),
      ...(stage === "deliver" ? [line("narrate", { stage, agent: "Courier", detail: "Case written to the morning report", what: "Case written to the morning report", why })] : []),
      line("stage.finished", { stage, detail: "done" }),
    ]),
    line("case.completed", { detail: "all seven stages finished" }),
  ];
}

function project(lines: readonly LogLine[]) {
  const db = openReadModel(new Paths(mkdtempSync(path.join(tmpdir(), "nc-ending-rm-"))));
  lines.forEach((l) => applyLine(db, l));
  const [row] = listCases(db, WS);
  const detail = getCase(db, WS, CASE);
  db.close();
  return { row, detail };
}

describe("existing night logs, after a rebuild of the read model", () => {
  it("show each way a case ends without a fix truly", () => {
    const cases: readonly [string, string][] = [
      ["could not reproduce: all test runs passed", "not_reproduced"],
      ["no bug to hunt: no SonarQube project set for this repo", "no_leads"],
      ["the SonarQube issue is already closed: nothing to fix", "nothing_to_fix"],
      ["SonarQube calls this a bug, so it needs a failing test first: left to the bug hunt, nothing changed", "report_only"],
      ["review posted (event COMMENT): 1 proved finding(s), 0 suspected", "reviewed"],
      ["2 proved bug(s) queued as repo_bug cases; 1 suspected, not proven", "report_only"],
      ["report-only case (kind unknown)", "report_only"],
      ["quarantined by Screen: nothing from it ran (Security section, Needs you)", "needs_person"],
      ["fix parked, no PR opened: Needs you: the guard refused the diff", "needs_person"],
      ["PR #4 merged into night-integration; waiting for a person to review", "done"],
    ];
    for (const [why, status] of cases) {
      const { row, detail } = project(oldLog(why));
      expect([why, row?.status]).toEqual([why, status]);
      expect(detail?.endingWhy).toBe(why);
      expect(detail?.stages.find((s) => s.stage === "investigate")?.status).toBe("skipped");
    }
  });

  it("go by the recorded outcome, never by words in the title", () => {
    const { row } = project(oldLog("PR #4 merged into night-integration; waiting for a person to review", "could not reproduce: flaky owner test"));
    expect(row?.status).toBe("done");
  });

  it("forget the outcome when a case is restarted, and the restarted stages wait again", () => {
    const { row, detail } = project([...oldLog("could not reproduce: all test runs passed"), line("case.restarted", { stage: "reproduce", detail: "restart 1 from Reproduce" })]);
    expect(row?.status).toBe("pending");
    expect(detail?.ending).toBeUndefined();
    expect(detail?.stages.find((s) => s.stage === "investigate")?.status).toBe("pending");
  });

  it("leave a case alone when the same case is only queued again (a duplicate)", () => {
    const { row } = project([...oldLog("could not reproduce: all test runs passed"), line("case.deduped", { detail: "Owner tests fail (already done)", idempotentSkip: true })]);
    expect(row?.status).toBe("not_reproduced");
  });
});

describe("the ending vocabulary", () => {
  it("maps every outcome to a case status that never claims a fix it didn't make", () => {
    expect(endingFromWhy("something new")).toBe("report_only");
    expect(caseStatusOf("fixed")).toBe("done");
    for (const e of ["not_reproduced", "nothing_to_fix", "no_leads", "reviewed", "report_only", "needs_proof", "hunted"] as const) {
      expect(caseStatusOf(e)).not.toBe("done");
    }
    for (const e of ["draft", "parked", "quarantined", "could_not_run", "sonar_unavailable"] as const) {
      expect(caseStatusOf(e)).toBe("needs_person");
    }
  });
});
