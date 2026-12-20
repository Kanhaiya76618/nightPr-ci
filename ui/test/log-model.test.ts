import { describe, expect, it } from "vitest";
import {
  averageStageMs, caseFacts, caseGroup, crew, crewStatus, culprits, flakyTests, nightQueue, repoWatch, resumeBanner, stageDurations, tookMs, weather,
  type LogLine,
} from "../src/log-model.js";
import { href, parseRoute } from "../src/route.js";
import { howItStarted, whereNow } from "../src/case/CaseView.js";

const WS = "petclinic-team";
let n = 0;
const line = (event: string, extra: Partial<LogLine> = {}): LogLine => ({
  ts: new Date(Date.UTC(2026, 11, 20, 23, 0, n++)).toISOString(),
  ws: WS, night: "2026-12-20", caseId: "c1", agent: "Reproducer", stage: null, step: null, event, detail: "", ...extra,
});

describe("facts from the night log", () => {
  it("times each stage (the last run after a resume), counts steps and cost, and reads the resume line", () => {
    n = 0;
    const lines = [
      line("case.enqueued", { agent: "Watchman", detail: "Tests fail" }),
      line("case.leased", { agent: "host-w1" }),
      line("stage.started", { stage: "trigger" }),
      line("step.finished", { stage: "trigger", costUsd: 0.01 }),
      line("stage.finished", { stage: "trigger", detail: "done" }),
      line("stage.started", { stage: "reproduce" }),
      line("case.resumed", { agent: "worker", detail: "Resumed case c1 at Reproduce (stage 3 of 7). Skipped 2 finished stages and 9 finished steps." }),
      line("stage.started", { stage: "reproduce" }),
    ];
    const f = caseFacts(lines).get("c1");
    expect(f?.stageMs).toEqual({ trigger: 2_000 });
    expect(f?.runningSince).toEqual({ reproduce: lines[7]?.ts });
    expect(f).toMatchObject({ steps: 1, costUsd: 0.01, worker: "host-w1", resumeLine: "Resumed at Reproduce after restart: skipped 2 finished stages and 9 finished steps" });
    const now = Date.parse(lines[7]?.ts ?? "") + 5_000;
    expect(stageDurations(f, now)).toEqual({ trigger: 2_000, reproduce: 5_000 });
    expect(tookMs(f, now)).toBe(11_000);
    expect(averageStageMs(f === undefined ? [] : [f, { ...f, stageMs: { trigger: 4_000 } }])).toEqual({ trigger: 3_000 });
  });

  it("shows workers as executors, busy until their case ends, and the queue in arrival order", () => {
    const lines = [
      line("case.enqueued", { caseId: "a", detail: "A" }),
      line("case.enqueued", { caseId: "b", detail: "B" }),
      line("case.enqueued", { caseId: "c", detail: "C" }),
      line("case.leased", { caseId: "a", agent: "w1" }),
      line("case.leased", { caseId: "b", agent: "w2" }),
      line("case.completed", { caseId: "b", agent: "worker" }),
    ];
    expect(crew(lines)).toEqual([{ worker: "w1", busy: true, ws: WS, caseId: "a" }, { worker: "w2", busy: false }]);
    expect(crewStatus(crew(lines))).toBe("2 workers");
    expect(crewStatus([{ worker: "w", busy: false }])).toBe("1 worker");
    expect(crewStatus([])).toBe("no workers seen yet");
    expect(nightQueue(lines)).toEqual([{ ws: WS, caseId: "c", title: "C", position: 1 }]);
  });

  it("finds flaky tests and Night Bisect culprits in the narration", () => {
    const lines = [
      line("narrate", { stage: "reproduce", why: "2 of 3 runs failed; flaky: A.b, C.d" }),
      line("narrate", { what: "Night Bisect: first bad commit abc123" }),
    ];
    expect(flakyTests(lines)).toEqual([{ test: "A.b", caseId: "c1" }, { test: "C.d", caseId: "c1" }]);
    expect(culprits(lines)).toHaveLength(1);
  });

  it("reads no banner from another line, and rates the last five nights", () => {
    expect(resumeBanner("something else")).toBeUndefined();
    expect(weather([])).toEqual({ icon: "○", label: "no nights yet" });
    expect(weather([{ night: "2026-12-20", status: "done" }])).toEqual({ icon: "☀", label: "1 of the last 1 nights healthy" });
    expect(weather([{ night: "2026-12-20", status: "failed" }, { night: "2026-12-19", status: "done" }]).label).toBe("1 of the last 2 nights healthy");
  });
});

describe("routes", () => {
  it("parses each tab, and the case's selected stage", () => {
    expect(parseRoute("#/petclinic-team/case/3523ccf763b4/reproduce")).toEqual({ ws: WS, tab: "case", id: "3523ccf763b4", stage: "reproduce" });
    expect(parseRoute("#/petclinic-team/theatre/3523ccf763b4")).toEqual({ ws: WS, tab: "theatre", id: "3523ccf763b4" });
    expect(parseRoute("#/petclinic-team/report/2026-12-20")).toEqual({ ws: WS, tab: "report", id: "2026-12-20" });
    expect(parseRoute("")).toEqual({ tab: "case" });
    expect(parseRoute("#/%E0%A4%A/console")).toEqual({ tab: "console" });
    expect(parseRoute("#/petclinic-team/nope")).toEqual({ ws: WS, tab: "case" });
    expect(href.case(WS, "x", "verify")).toBe("#/petclinic-team/case/x/verify");
    expect(href.theatre(WS)).toBe("#/petclinic-team/theatre");
  });
});

describe("case card words", () => {
  const stages = (statuses: readonly string[]) => ["trigger", "screen", "reproduce"].map((stage, i) => ({ stage, status: statuses[i] ?? "pending", why: "" }));
  it("says where the case is now", () => {
    expect(whereNow({ status: "running", stages: stages(["done", "done", "running"]) })).toBe("Working on it now, at the Reproduce stage");
    expect(whereNow({ status: "needs_person", stages: stages(["done", "needs_person"]) })).toBe("Waiting for you, at the Screen stage");
    expect(whereNow({ status: "failed", stages: stages(["failed"]) })).toBe("Stopped at the Trigger stage");
    expect(whereNow({ status: "pending", stages: stages([]) })).toBe("Waiting in the night queue");
  });

  it("says how it started", () => {
    expect(howItStarted({ title: "CI red on night-integration: A", narration: [] })).toBe("Picked up on its own, from the failed CI run");
    expect(howItStarted({ title: "Review PR #4: x", narration: [] })).toBe("Picked up on its own, from a pull request to review");
    const n = { ts: "", agent: "Watchman", caseId: "c", event: "narrate", why: "run-now request; ..." };
    expect(howItStarted({ title: "x", narration: [n] })).toBe("Started by a person, with a run-now request");
  });

  it("groups cases for the filter tabs by kind, else by the title the crew wrote", () => {
    expect(caseGroup({ kind: "repo_bug", title: "x" })).toBe("hunt");
    expect(caseGroup({ kind: "sonar_issue", title: "x" })).toBe("other");
    expect(caseGroup({ title: "Bug in A.java: npe" })).toBe("hunt");
    expect(caseGroup({ title: "Review PR #3: y" })).toBe("pr");
    expect(caseGroup({ title: "Sonar S1 in a.ts: m" })).toBe("other");
    expect(caseGroup({ title: "CI red on night-integration: T" })).toBe("ci");
  });

  it("keeps the Watchman's checks as one timestamped line each, newest first", () => {
    const lines = [
      line("case.enqueued", { agent: "Watchman", detail: "CI red on night-integration: T" }),
      line("source.missing", { agent: "Watchman", caseId: null, detail: "petclinic sonar: no project" }),
      line("narrate", { agent: "Watchman", what: "Queued" }),
      line("step.finished", { agent: "Reproducer", detail: "x" }),
    ];
    expect(repoWatch(lines).map((w) => w.text)).toEqual(["no project", "case opened: CI red on night-integration: T"]);
  });

  it("never shows raw JSON lines in Repo watch", () => {
    const lines = [
      line("step.finished", { agent: "Watchman", stage: "trigger", step: "fingerprint", detail: '{"caseId":"3523ccf763b4"}' }),
      line("stage.finished", { agent: "Watchman", stage: "trigger", detail: "done" }),
      line("control.rejected", { agent: "Watchman", caseId: null, detail: '{"type":"run-now"}' }),
      line("case.enqueued", { agent: "Watchman", detail: "CI red on night-integration: T" }),
    ];
    expect(repoWatch(lines).map((w) => w.text)).toEqual(["case opened: CI red on night-integration: T"]);
  });

  it("shortens Repo watch lines and collapses repeats into one line with a count", () => {
    const missing = (): LogLine => line("source.missing", {
      agent: "Watchman", caseId: null,
      detail: "petclinic-night checks: no night-integration branch on Kanhaiya76618/spring-petclinic-night; nothing to do, checked again every 5 min",
    });
    const lines = [missing(), missing(), line("case.enqueued", { agent: "Watchman", detail: "CI red" }), missing(), missing()];
    const watch = repoWatch(lines);
    expect(watch.map((w) => [w.text, w.count])).toEqual([
      ["no night-integration branch, checking every 5 min", 4],
      ["case opened: CI red", 1],
    ]);
    expect(watch[0]?.ts).toBe(lines[4]?.ts);
    const many = Array.from({ length: 30 }, (_, i) => line("cases.deferred", { agent: "Watchman", caseId: null, detail: `deferred ${i}` }));
    expect(repoWatch(many)).toHaveLength(20);
  });
});
