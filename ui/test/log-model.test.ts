import { describe, expect, it } from "vitest";
import {
  averageStageMs, caseFacts, crew, crewStatus, culprits, flakyTests, nightQueue, resumeBanner, stageDurations, tookMs, weather, type LogLine,
} from "../src/log-model.js";
import { breadcrumb, href, parseRoute } from "../src/route.js";
import { resultHeadline } from "../src/pages/case-panels.js";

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
    expect(crewStatus(crew(lines))).toBe("2 executors · running");
    expect(crewStatus([{ worker: "w", busy: false }])).toBe("1 executor · idle");
    expect(crewStatus([])).toBe("no executors seen yet");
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

describe("routes and breadcrumb", () => {
  it("parses each page and builds Dashboard › workspace › repo › #case", () => {
    expect(parseRoute("#/petclinic-team/case/3523ccf763b4/sonar")).toEqual({ ws: WS, page: "case", id: "3523ccf763b4", section: "sonar" });
    expect(parseRoute("#/petclinic-team/all/flaky")).toEqual({ ws: WS, page: "repo", section: "flaky" });
    expect(parseRoute("")).toEqual({ page: "dashboard" });
    expect(parseRoute("#/%E0%A4%A/console")).toEqual({ page: "console" });
    expect(breadcrumb({ ws: WS, page: "case", id: "3523ccf763b4" }).map((c) => c.label)).toEqual(["Dashboard", WS, "all repos", "#3523ccf763b4"]);
    expect(href.case(WS, "x", "console")).toBe("#/petclinic-team/case/x/console");
  });
});

describe("result headline", () => {
  const stages = (over: Record<string, { status: string; why: string }>) =>
    ["trigger", "screen", "reproduce"].map((stage) => ({ stage, status: "done", why: "", ...over[stage] }));
  it("leads with a stuck stage, else what Reproduce found", () => {
    expect(resultHeadline({ status: "running", stages: stages({ reproduce: { status: "done", why: "3 of 3 runs failed" } }) }).text).toBe("Reproduced: 3 of 3 runs failed");
    expect(resultHeadline({ status: "failed", stages: stages({ screen: { status: "failed", why: "quarantined" } }) })).toEqual({ text: "Failed at Screen: quarantined", status: "failed" });
    expect(resultHeadline({ status: "pending", stages: stages({}) }).text).toBe("Waiting for the first stage to report.");
  });
});
