import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CaseDetail } from "../src/api.js";
import { CaseScreen } from "../src/case/CaseScreen.js";
import { activeTime, caseTitle, defaultSelection, failureSummary, firstErrorLine, stageSteps, statusWord } from "../src/case/case-model.js";
import { ansiSegments } from "../src/case/LogView.js";
import type { LogLine } from "../src/log-model.js";

const WS = "petclinic-team";
const ID = "3523ccf763b4";
const SHA = "a4a22c5".padEnd(40, "0");
const STAGES = ["trigger", "screen", "reproduce", "investigate", "change", "verify", "deliver"];

const MAVEN = [
  "[INFO] Running org.springframework.samples.petclinic.owner.OwnerControllerTests",
  "[ERROR] Tests run: 12, Failures: 2, Errors: 0, Skipped: 0, Time elapsed: 1.2 s <<< FAILURE! - in org.springframework.samples.petclinic.owner.OwnerControllerTests",
  "[ERROR] testProcessCreationFormHasErrors  Time elapsed: 0.1 s  <<< FAILURE!",
  "[INFO] Results:",
  "[ERROR] Failures: ",
  "[ERROR]   OwnerControllerTests.testProcessCreationFormHasErrors:91 Status expected:<200> but was:<302>",
  "[ERROR]   OwnerControllerTests.testShowOwner:120 Model attribute 'owner' was missing",
  "[ERROR] Tests run: 40, Failures: 2, Errors: 0, Skipped: 0",
  "[INFO] BUILD FAILURE",
].join("\n");

let sec = 0;
const at = (): string => new Date(Date.UTC(2026, 11, 21, 16, 0, sec++)).toISOString();
const line = (event: string, over: Partial<LogLine> = {}): LogLine => ({
  ts: at(), ws: WS, night: "2026-12-21", caseId: ID, agent: "Reproducer", stage: null, step: null, event, detail: "", ...over,
});

function stageLines(failInvestigate: boolean): LogLine[] {
  sec = 0;
  const out: LogLine[] = [line("case.leased", { agent: "w1" })];
  for (const stage of ["trigger", "screen", "reproduce"]) {
    out.push(line("stage.started", { stage }));
    if (stage === "reproduce") {
      for (const n of [1, 2, 3]) {
        out.push(line("step.started", { stage, step: `test-run-${n}` }));
        out.push(line("step.finished", { stage, step: `test-run-${n}`, detail: JSON.stringify({ exitCode: 1, failingTests: ["OwnerControllerTests.testShowOwner"], durationMs: 900, timedOut: false }) }));
      }
    } else {
      out.push(line("step.started", { stage, step: "check" }), line("step.finished", { stage, step: "check", detail: "{}" }));
    }
    out.push(line("stage.finished", { stage, detail: "done" }));
  }
  if (failInvestigate) {
    out.push(line("stage.started", { stage: "investigate" }), line("stage.failed", { stage: "investigate", detail: "the Detective's model answered 429: rate limited" }), line("case.failed", { detail: "investigate" }));
  } else {
    out.push(line("stage.started", { stage: "investigate" }));
  }
  return out;
}

function detail(status: string, failInvestigate: boolean, over: Partial<CaseDetail> = {}): CaseDetail {
  const statuses = ["done", "done", "done", failInvestigate ? "failed" : "running", "pending", "pending", "pending"];
  return {
    caseId: ID, title: "CI red on night-integration: build", night: "2026-12-21", status, stage: "investigate", prNumber: null, resumed: false,
    updatedAt: "2026-12-21T16:01:00Z", narration: [], frames: [],
    stages: STAGES.map((stage, i) => ({ stage, status: statuses[i] ?? "pending", why: stage === "reproduce" ? "3 of 3 runs failed" : stage === "investigate" && failInvestigate ? "the Detective's model answered 429" : "" })),
    ...over,
  };
}

const render = (props: Partial<Parameters<typeof CaseScreen>[0]> & { c: CaseDetail; lines: LogLine[] }): string =>
  renderToStaticMarkup(createElement(CaseScreen, { ws: WS, output: MAVEN, selection: {}, reducedMotion: true, now: Date.parse("2026-12-21T16:05:00Z"), ...props }));

const text = (html: string): string => html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'");

describe("the header says the status once, in one word", () => {
  it("uses Passed, Failed, Running, Waiting, Skipped, Cancelled and Needs you", () => {
    expect(["done", "failed", "running", "pending", "skipped", "cancelled", "needs_person"].map(statusWord))
      .toEqual(["Passed", "Failed", "Running", "Waiting", "Skipped", "Cancelled", "Needs you"]);
  });

  it("shows the status word once on the whole page", () => {
    const html = render({ c: detail("failed", true), lines: stageLines(true) });
    expect(text(html).match(/\bFailed\b/g)).toHaveLength(1);
    expect(html).not.toContain("Stopped or failed");
  });

  it("titles the case by the real failure: the failing test class and the branch", () => {
    expect(caseTitle({ title: "CI red on night-integration: build", ref: "night-integration" }, failureSummary(MAVEN))).toBe("OwnerControllerTests failing on night-integration");
    expect(caseTitle({ title: "CI red on night-integration: build" }, undefined)).toBe("CI red on night-integration: build");
    expect(render({ c: detail("running", false, { ref: "night-integration" }), lines: stageLines(false) })).toContain(">OwnerControllerTests failing on night-integration</h1>");
  });
});

describe("failed steps and the log", () => {
  it("reads each step's status, failing a test run that exited non-zero", () => {
    const steps = stageSteps(stageLines(false), ID, "reproduce", "done", Date.parse("2026-12-21T16:05:00Z"));
    expect(steps.map((s) => [s.id, s.status])).toEqual([["test-run-1", "failed"], ["test-run-2", "failed"], ["test-run-3", "failed"]]);
    expect(steps[0]?.durationMs).toBe(1_000);
  });

  it("selects a failed row by default: a failed stage first, else the first failed step", () => {
    const lines = stageLines(false);
    const steps = (stage: string) => stageSteps(lines, ID, stage, "done", 0);
    expect(defaultSelection(detail("running", false).stages, steps)).toEqual({ stage: "reproduce", step: "test-run-1" });
    expect(defaultSelection(detail("failed", true).stages, steps)).toEqual({ stage: "investigate" });
  });

  it("opens the failed step's log by itself, marks error lines and the first one to scroll to", () => {
    const html = render({ c: detail("running", false), lines: stageLines(false) });
    expect(html).toMatch(/<a class="step-row step-failed"[^>]*aria-current="step"[^>]*>[\s\S]*?test-run-1/);
    expect(firstErrorLine(MAVEN.split("\n"))).toBe(2);
    expect(html).toMatch(/<div class="log-line log-error" id="L2" data-first-error="true">/);
    expect(html.match(/class="log-line log-error"/g)?.length).toBeGreaterThanOrEqual(5);
  });

  it("shows a failed stage's error instead of saying it has not reported", () => {
    const html = render({ c: detail("failed", true), lines: stageLines(true) });
    expect(html).toContain("the Detective&#x27;s model answered 429: rate limited");
    expect(html).not.toContain("not reported");
  });

  it("colours ANSI output without letting raw escape codes through", () => {
    const esc = String.fromCharCode(27);
    expect(ansiSegments(`${esc}[1;31m[ERROR]${esc}[0m ok`)).toEqual([{ text: "[ERROR]", classes: "ansi-bold ansi-red" }, { text: " ok", classes: "" }]);
  });
});

describe("failure summary", () => {
  it("lists the failing tests from a Maven log, each linking to its line", () => {
    expect(failureSummary(MAVEN)).toEqual({
      headline: "2 tests failed in OwnerControllerTests",
      classes: ["OwnerControllerTests"],
      tests: [{ name: "OwnerControllerTests.testProcessCreationFormHasErrors", line: 6 }, { name: "OwnerControllerTests.testShowOwner", line: 7 }],
    });
    const html = render({ c: detail("running", false), lines: stageLines(false) });
    expect(html).toContain("2 tests failed in OwnerControllerTests");
    expect(html).toContain(`href="#/${WS}/case/${ID}/reproduce/test-run-1/L6"`);
  });

  it("falls back to the last 30 lines when nothing parses", () => {
    expect(failureSummary("npm ERR! code ELIFECYCLE\nsomething broke")).toBeUndefined();
    const long = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n");
    const html = render({ c: detail("running", false), lines: stageLines(false), output: long });
    const card = /<section class="failure-card"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
    expect(card).toContain("Last 30 lines");
    expect(card).toContain("line 50");
    expect(card).toContain("line 21");
    expect(card).not.toContain("line 20\n");
  });
});

describe("empty sections are not shown", () => {
  it("hides the meta parts, the summary card and the resume row when there is nothing to show", () => {
    const html = render({ c: detail("failed", true), lines: stageLines(true) });
    expect(html).not.toContain("CI run");
    expect(html).not.toContain("failure-card");
    expect(html).not.toContain("Resumed");
    expect(html).not.toContain("legend");
    expect(html).not.toContain("callout");
  });

  it("shows the resume row in the stage list, not a banner", () => {
    const lines = [...stageLines(false), line("case.resumed", { agent: "worker", detail: "Resumed case x at Reproduce (stage 3 of 7). Skipped 2 finished stages and 9 finished steps." })];
    const html = render({ c: detail("running", false, { resumed: true }), lines });
    expect(html).toMatch(/<li class="info-row">Resumed after restart at \d\d:\d\d, skipped 2 stages and 9 steps<\/li>/);
    expect(html).not.toContain("banner");
  });
});

describe("meta line", () => {
  it("shows the real repository, branch, commit, CI run, attempt, active time and model", () => {
    const c = detail("failed", true, {
      repo: "petclinic-night", github: "Kanhaiya76618/spring-petclinic-night", ref: "night-integration", sha: SHA, subject: "Tighten owner validation",
      ciRunId: 901, ciRunUrl: "https://github.com/Kanhaiya76618/spring-petclinic-night/runs/901", attempt: 3, maxAttempts: 10, model: "openai:google/gemini-3.5-flash-lite",
    });
    const html = render({ c, lines: stageLines(true) });
    expect(html).toContain('href="https://github.com/Kanhaiya76618/spring-petclinic-night">petclinic-night</a>');
    expect(html).toContain('href="https://github.com/Kanhaiya76618/spring-petclinic-night/commit/' + SHA + '">a4a22c5</a> Tighten owner validation');
    expect(html).toContain("from CI run #901 ↗");
    expect(html).toContain("attempt 3 of 10");
    expect(html).toContain("openai:google/gemini-3.5-flash-lite");
    expect(html).not.toContain("all repos");
  });

  it("says no model was used yet before Investigate runs", () => {
    const c = detail("running", false, { model: "openai:m", stages: STAGES.map((stage, i) => ({ stage, status: i < 2 ? "done" : i === 2 ? "running" : "pending", why: "" })) });
    expect(render({ c, lines: stageLines(false).slice(0, 8) })).toContain("no model used yet");
  });

  it("counts active time over attempts, not wall clock", () => {
    sec = 0;
    const lines = [
      line("case.leased"), line("stage.started", { stage: "trigger" }), line("stage.finished", { stage: "trigger", detail: "done" }),
      line("stage.started", { stage: "screen" }),
      { ...line("case.leased"), ts: "2026-12-21T17:00:00.000Z" }, { ...line("stage.started", { stage: "screen" }), ts: "2026-12-21T17:00:01.000Z" },
      { ...line("stage.finished", { stage: "screen", detail: "done" }), ts: "2026-12-21T17:00:05.000Z" },
    ];
    expect(activeTime(lines, ID, Date.parse("2026-12-21T18:00:00Z"))).toEqual({ ms: 5_000, attempts: 2 });
  });
});
