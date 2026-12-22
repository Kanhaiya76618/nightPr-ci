import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { caseFromFixture, fixtureDir, loadFixture } from "../src/replay/fixture.js";
import { replayPorts } from "../src/replay/ports.js";
import type { CasePorts } from "../src/stages/context.js";
import { ReplayGithub, readEffects } from "../src/tools/replay-github.js";
import { runCase } from "../src/workflow/run-case.js";
import { readLog } from "./helpers.js";

const WS = "petclinic-team";
const REPO = "petclinic-night";
let paths: Paths;
let journal: SqliteOmegaDurableTaskJournalStore;

beforeAll(() => {
  process.env["OMEGA_HOME"] ??= mkdtempSync(path.join(tmpdir(), "nc-omega-home-"));
});
beforeEach(async () => {
  paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-verify-")));
  journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
});
afterEach(() => journal.close());

const lesson = { kind: "convention" as const, text: "Owner fields are validated with annotations", files: ["Owner.java"], sourcePrs: [41], confidence: 0.8, status: "proposed" as const };

async function run(over: (base: CasePorts) => Partial<CasePorts>) {
  const fixture = loadFixture(fixtureDir(WS, REPO));
  const base = replayPorts(fixture);
  const ports = { ...base, ...over(base) };
  const github = new ReplayGithub({ file: paths.replayGithub(WS), workspaceId: WS });
  const outcome = await runCase(caseFromFixture(WS, REPO, fixture, new Date()), { paths, journal, github, log: new NightLog(paths, WS), fixture, ports });
  return { outcome, lines: readLog(paths, WS), effects: readEffects(paths.replayGithub(WS)) };
}

describe("Verify stage", () => {
  it("feeds recalled lessons to Tirion and a Learned from list into the PR, then promotes and merges", async () => {
    const tasks: string[] = [];
    const { outcome, effects, lines } = await run((b) => ({
      recallLessons: async () => [lesson],
      runFixer: async (t) => { tasks.push(t); return b.runFixer(t); },
    }));
    expect(outcome.status).toBe("succeeded");
    expect(tasks[0]).toContain("(hint, convention) Owner fields are validated with annotations [from PR #41]");
    expect(effects.map((e) => e.kind)).toEqual(["push", "pr", "pr-body", "comment", "label", "merge"]);
    expect(lines.find((l) => l.event === "narrate" && l.stage === "change")?.source).toMatchObject({ type: "lesson", ref: "PR #41" });
    expect(lines.find((l) => l.stage === "verify" && l.event === "stage.finished")?.detail).toBe("done");
  });

  it("retries once with the failing evidence, then passes", async () => {
    const tasks: string[] = [];
    let attempt = 0;
    const { effects, lines } = await run((b) => ({
      runFixer: async (t) => { tasks.push(t); return b.runFixer(t); },
      runVerifyTests: async (n) => {
        if (n === 1) {
          attempt += 1;
        }
        return attempt === 1 ? { exitCode: 1, failingTests: ["OwnerTests.a"], durationMs: 1, timedOut: false } : b.runVerifyTests(n);
      },
    }));
    expect(tasks).toHaveLength(2);
    expect(tasks[1]).toContain("Your previous attempt failed verification");
    expect(tasks[1]).toContain("> failing tests: OwnerTests.a");
    expect(lines.some((l) => l.event === "narrate" && l.what === "Verify attempt 1 failed")).toBe(true);
    expect(effects.filter((e) => e.kind === "pr")).toHaveLength(1);
    expect(effects.some((e) => e.kind === "merge")).toBe(true);
  });

  it("parks the case after a second failure: the PR stays a draft and nothing is merged", async () => {
    const { effects, lines } = await run(() => ({
      cloudGate: async () => ({ status: "failed", reason: "SonarQube Cloud PR gate ERROR", failedConditions: ["new_coverage=40"] }),
    }));
    expect(effects.filter((e) => e.kind === "pr")).toHaveLength(1);
    expect(effects.some((e) => e.kind === "merge")).toBe(false);
    expect(lines.find((l) => l.stage === "verify" && l.event === "stage.finished")?.detail).toBe("needs_person");
    expect(lines.find((l) => l.stage === "deliver" && l.event === "narrate")?.why).toMatch(/stays a draft \(promotion: (reject|needs_human)\)/);
  });

  it("parks without pushing when the retry's diff breaks a guard rule", async () => {
    let calls = 0;
    const { effects } = await run((b) => ({
      runVerifyTests: async () => ({ exitCode: 1, failingTests: ["T.a"], durationMs: 1, timedOut: false }),
      readChangeSet: async () => {
        calls += 1;
        const cs = await b.readChangeSet();
        return calls <= 2 ? cs : { ...cs, files: [{ path: ".github/workflows/ci.yml", added: 1, removed: 0, status: "M" as const, addedLines: [] }] };
      },
    }));
    expect(effects).toEqual([]);
  });
});
