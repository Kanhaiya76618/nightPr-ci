import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openAuditLedger } from "../src/guard/audit.js";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { caseFromFixture, fixtureDir, loadFixture, type ReplayFixture } from "../src/replay/fixture.js";
import { replayPorts } from "../src/replay/ports.js";
import type { CaseContext, CasePorts } from "../src/stages/context.js";
import { change, reproduce } from "../src/stages/stages.js";
import { ReplayGithub, readEffects } from "../src/tools/replay-github.js";
import { DEFAULT_GUARD_POLICY, runCase } from "../src/workflow/run-case.js";
import { readLog } from "./helpers.js";

const WS = "petclinic-team";
const REPO = "petclinic-night";
const SENTINEL = fileURLToPath(new URL("./fixtures/sentinel/", import.meta.url));

let paths: Paths;
let journal: SqliteOmegaDurableTaskJournalStore;

beforeEach(async () => {
  paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-m2-")));
  journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
});

afterEach(() => {
  journal.close();
});

/** A copy of the recorded case with some files swapped. */
function fixtureWith(edit: (dir: string) => void): ReplayFixture {
  const dir = mkdtempSync(path.join(tmpdir(), "nc-fixture-"));
  cpSync(fixtureDir(WS, REPO), dir, { recursive: true });
  edit(dir);
  return loadFixture(dir);
}

/** Replay ports that count every call to Docker, Tirion and bisect stand-ins. */
function spyPorts(fixture: ReplayFixture, over: Partial<CasePorts> = {}) {
  const calls = { runTests: 0, runFixer: 0, probe: 0 };
  const base = replayPorts(fixture);
  const ports: CasePorts = {
    ...base,
    runTests: async (n) => { calls.runTests += 1; return base.runTests(n); },
    runFixer: async (t) => { calls.runFixer += 1; return base.runFixer(t); },
    probe: async (sha) => { calls.probe += 1; return base.probe(sha); },
    ...over,
  };
  return { ports, calls };
}

async function run(fixture: ReplayFixture, ports: CasePorts) {
  const github = new ReplayGithub({ file: paths.replayGithub(WS), workspaceId: WS });
  const payload = caseFromFixture(WS, REPO, fixture, new Date());
  const outcome = await runCase(payload, { paths, journal, github, log: new NightLog(paths, WS), fixture, ports });
  const lines = readLog(paths, WS);
  return { outcome, payload, lines, started: lines.filter((l) => l.event === "stage.started").map((l) => l.stage) };
}

describe("M2 pipeline", () => {
  it("runs Screen's seven checks, bisects to the culprit and delivers the recorded case", async () => {
    const fixture = loadFixture(fixtureDir(WS, REPO));
    const { ports, calls } = spyPorts(fixture);
    const { outcome, lines } = await run(fixture, ports);
    expect(outcome.status).toBe("succeeded");
    const checks = lines.filter((l) => l.stage === "screen" && l.event === "step.finished").map((l) => l.step);
    expect(checks).toEqual(["check-identity", "check-imposter_commit", "check-tripwire", "check-exfiltration",
      "check-secret_added", "check-dependency", "check-prompt_injection"]);
    expect(lines.find((l) => l.event === "narrate" && l.stage === "screen")?.what).toBe("Screen verdict: clear");
    expect(lines.find((l) => l.event === "narrate" && l.what?.startsWith("Night Bisect"))?.what).toBe("Night Bisect: first bad commit c3d4e5f");
    // Three commits after the last green one, HEAD known bad: two probes (good, then bad) find the culprit.
    expect(calls).toEqual({ runTests: 3, runFixer: 1, probe: 2 });
    expect(readEffects(paths.replayGithub(WS)).map((e) => e.kind)).toEqual(["push", "pr", "pr-body", "comment", "label", "merge"]);
  });

  it("never runs tests, Tirion or a probe for a quarantined case, and goes straight to Deliver", async () => {
    const fixture = fixtureWith((dir) => {
      const exfil = JSON.parse(readFileSync(path.join(SENTINEL, "exfil-plugin.json"), "utf8")) as Record<string, unknown>;
      writeFileSync(path.join(dir, "screen.json"), JSON.stringify({ input: exfil["input"], recorded: exfil["recorded"] }));
    });
    const { ports, calls } = spyPorts(fixture);
    const { outcome, started, lines } = await run(fixture, ports);
    expect(outcome.status).toBe("succeeded");
    expect(calls).toEqual({ runTests: 0, runFixer: 0, probe: 0 });
    expect(started).toEqual(["trigger", "screen", "deliver"]);
    expect(readEffects(paths.replayGithub(WS))).toEqual([]);
    expect(lines.find((l) => l.event === "narrate" && l.stage === "deliver")?.why).toMatch(/quarantined by Screen: nothing from it ran/);
  });

  it("goes from Reproduce to Deliver when the failure doesn't reproduce", async () => {
    const fixture = fixtureWith((dir) => {
      const file = path.join(dir, "case.json");
      const c = JSON.parse(readFileSync(file, "utf8")) as { reproduce: { runs: { exitCode: number; failingTests: string[] }[] } };
      c.reproduce.runs = c.reproduce.runs.map((r) => ({ ...r, exitCode: 0, failingTests: [] }));
      writeFileSync(file, JSON.stringify(c));
    });
    const { ports, calls } = spyPorts(fixture);
    const { started, lines } = await run(fixture, ports);
    expect(started).toEqual(["trigger", "screen", "reproduce", "deliver"]);
    expect(calls.runFixer).toBe(0);
    expect(lines.find((l) => l.event === "narrate" && l.stage === "deliver")?.why).toBe("could not reproduce: all test runs passed");
  });

  it("parks the case when the guard refuses Tirion's diff, pushes nothing, and audits the refusal", async () => {
    const fixture = loadFixture(fixtureDir(WS, REPO));
    const { ports } = spyPorts(fixture, {
      readChangeSet: async () => ({
        baseSha: "a50bfb6", headSha: "5e1d0c93b7a2f4e6d8c0b1a3f5e7d9c2b4a6f8e0",
        files: [{ path: "src/test/java/org/x/OwnerControllerTests.java", added: 1, removed: 3, status: "M", addedLines: [] }],
      }),
    });
    const { outcome, lines } = await run(fixture, ports);
    expect(outcome.status).toBe("succeeded");
    expect(lines.find((l) => l.stage === "change" && l.event === "stage.finished")?.detail).toBe("needs_person");
    expect(readEffects(paths.replayGithub(WS))).toEqual([]);
    const denied = (await openAuditLedger(paths, WS).list({ decision: "deny" })).map((e) => e.authorization.metadata?.["rule"]);
    expect(denied).toEqual(["existing_test_edit"]);
  });

  it("refuses Docker and Tirion before a Screen verdict or on quarantine, and audits it", async () => {
    const fixture = loadFixture(fixtureDir(WS, REPO));
    const ctx: CaseContext = {
      paths,
      payload: caseFromFixture(WS, REPO, fixture, new Date()), journal, fixture,
      github: new ReplayGithub({ file: paths.replayGithub(WS), workspaceId: WS }),
      log: new NightLog(paths, WS), ports: spyPorts(fixture).ports, audit: openAuditLedger(paths, WS),
      policy: DEFAULT_GUARD_POLICY, flags: { untrustedText: false }, resumed: false,
    };
    await expect(reproduce(ctx, {})).rejects.toThrow(/guard refused run_tests: no Screen verdict yet/);
    await expect(change(ctx, { verdict: "caution", outcome: "failed", diagnosis: "{}" })).rejects.toThrow();
    await expect(reproduce(ctx, { verdict: "quarantine" })).rejects.toThrow(/quarantined/);
    const entries = await ctx.audit.list();
    expect(entries.map((e) => [e.authorization.action, e.authorization.decision])).toEqual([
      ["run_tests", "deny"], ["run_tirion", "allow"], ["run_tests", "deny"],
    ]);
  });
});
