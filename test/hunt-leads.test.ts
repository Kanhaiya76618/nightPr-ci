import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rankLeads, type SonarIssueInput } from "../src/hunt/leads.js";
import { huntWitnessPorts, type HuntWitnessInput } from "../src/live/hunt-witness.js";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { caseFromFixture, fixtureDir, loadFixture, type ReplayFixture } from "../src/replay/fixture.js";
import { replayPorts } from "../src/replay/ports.js";
import { buildReport } from "../src/report/report.js";
import type { CasePorts } from "../src/stages/context.js";
import { ReplayGithub } from "../src/tools/replay-github.js";
import { runCase } from "../src/workflow/run-case.js";
import { readLog } from "./helpers.js";

const journals: SqliteOmegaDurableTaskJournalStore[] = [];
afterEach(() => {
  journals.splice(0).forEach((j) => j.close());
});

const issue = (type: string, file: string, message = `${type} in ${file}`): SonarIssueInput => ({ key: message, rule: "java:S1", component: `o_r:${file}`, message, type });
const POLICY = { maxDiffLines: 200, forbiddenPaths: ["config/prod/**"], testPaths: ["qa/**"] };

describe("ranking SonarQube leads", () => {
  it("puts every BUG before every VULNERABILITY, so the cap can't cut a real bug", () => {
    const leads = rankLeads({
      projectKey: "o_r", max: 3,
      sonarIssues: [issue("VULNERABILITY", "src/V1.java"), issue("VULNERABILITY", "src/V2.java"), issue("BUG", "src/B1.java"), issue("VULNERABILITY", "src/V3.java"), issue("BUG", "src/B2.java")],
    });
    expect(leads.map((l) => l.file)).toEqual(["src/B1.java", "src/B2.java", "src/V1.java"]);
  });

  it("drops leads of any source in files the Fixer may not touch, before the cap, and still dedupes", () => {
    const leads = rankLeads({
      projectKey: "o_r", max: 2, policy: POLICY,
      sonarIssues: [
        issue("BUG", ".github/workflows/ci.yml"), issue("BUG", "Dockerfile"), issue("BUG", "config/prod/Db.java"), issue("BUG", "qa/Check.java"),
        issue("BUG", "src/Owner.java", "NPE"), issue("BUG", "src/Owner.java", "NPE"),
      ],
      sonarHotspots: [{ key: "H", ruleKey: "java:S2", component: "o_r:mvnw", message: "m" }, { key: "H2", ruleKey: "java:S2", component: "o_r:src/Repo.java", message: "m" }],
      lessons: [{ kind: "hotspot", text: "often fixed", files: [".github/workflows/sonar.yml"], sourcePrs: [1], confidence: 1, status: "proposed" }],
    });
    expect(leads.map((l) => l.file)).toEqual(["src/Owner.java", "src/Repo.java"]);
  });
});

type Answer = { issues: unknown[] } | number;

/** The live Hunter's lead search with SonarQube answering `answer` (a number: that HTTP status). */
async function search(over: { sonar?: boolean; token?: string; answer?: Answer }) {
  const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-leads-")));
  const asked: string[] = [];
  const fetchImpl = (async (url: string) => {
    asked.push(url);
    const answer = over.answer ?? { issues: [] };
    if (typeof answer === "number") {
      return new Response("", { status: answer });
    }
    return Response.json(url.includes("hotspots") ? { hotspots: [] } : answer);
  }) as unknown as typeof fetch;
  const input = {
    payload: { caseId: "0123456789ab", workspaceId: "team-a", kind: "repo_hunt", title: "Repo bug hunt on pet" }, paths, log: new NightLog(paths, "team-a"),
    ws: { id: "team-a", weight: 1 }, repo: { name: "pet", github: "o/r", ...(over.sonar === false ? {} : { sonar: { organization: "o", projectKey: "o_r", gate: "required" } }) },
    policy: POLICY, fetchImpl, sonarToken: over.token ?? "t", recall: async () => [],
  } as unknown as HuntWitnessInput;
  return { found: await huntWitnessPorts(input).hunt?.leads(), asked };
}

describe("why a hunt has no leads", () => {
  it("tells no project, SonarQube unavailable, and no open issue apart", async () => {
    expect((await search({ sonar: false })).found).toEqual({ leads: [], none: "no SonarQube project is set for this repo" });
    expect((await search({ answer: 503 })).found).toEqual({ leads: [], none: expect.stringMatching(/^SonarQube is unavailable: .*HTTP 503$/) });
    expect((await search({ token: "" })).found).toEqual({ leads: [], none: "SonarQube is unavailable: no SonarQube token is set for this workspace" });
    expect((await search({})).found).toEqual({ leads: [], none: "SonarQube has no open bug, vulnerability or security hotspot" });
  });

  it("does not say there is no open issue when there are some it may not hunt", async () => {
    const { found } = await search({ answer: { issues: [issue("VULNERABILITY", ".github/workflows/ci.yml")] } });
    expect(found).toEqual({ leads: [], none: "SonarQube has 1 open issue(s), but only in tests or in files the Fixer may not change" });
  });

  it("gives no reason when there are leads, and asks for a page big enough that bugs are not cut off", async () => {
    const { found, asked } = await search({ answer: { issues: [issue("BUG", "src/Owner.java")] } });
    expect(found).toMatchObject({ leads: [{ file: "src/Owner.java" }] });
    expect(found).not.toHaveProperty("none");
    expect(asked[0]).toContain("ps=500");
  });

  it("is narrated by the Hunter and in the morning report, instead of `could not reproduce`", async () => {
    const WS = "petclinic-team";
    const REPO = "petclinic-night";
    const recorded = loadFixture(fixtureDir(WS, REPO));
    const { verify, reproduce } = recorded.case;
    const fixture: ReplayFixture = { ...recorded, case: { verify, reproduce, kind: "repo_hunt", title: "Repo bug hunt", signature: { summary: "hunt:pet:1" } } };
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-hunt-none-")));
    const prove = vi.fn();
    const none = "no SonarQube project is set for this repo";
    const ports: CasePorts = {
      ...replayPorts(fixture), runTests: async () => ({ exitCode: 0, failingTests: [], durationMs: 1, timedOut: false, ranTests: true }),
      hunt: { leads: async () => ({ leads: [], none }), prove },
    };
    const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
    journals.push(journal);
    const payload = caseFromFixture(WS, REPO, fixture, new Date());
    const github = new ReplayGithub({ file: paths.replayGithub(WS), workspaceId: WS });
    expect((await runCase(payload, { paths, journal, github, log: new NightLog(paths, WS), fixture, ports })).status).toBe("succeeded");
    const lines = readLog(paths, WS);
    expect(lines.find((l) => l.event === "narrate" && l.agent === "Hunter")).toMatchObject({ stage: "change", what: "No leads to hunt", why: none });
    expect(prove).not.toHaveBeenCalled();
    const report = buildReport({ workspaceId: WS, night: payload.night, lines, budgetUsd: 5, duplicates: 0 });
    expect(report).toContain(`no bug to hunt: ${none}`);
    expect(report).not.toContain("could not reproduce");
  });
});
