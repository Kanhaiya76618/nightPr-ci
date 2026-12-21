import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { caseFromFixture, fixtureDir, loadFixture } from "../src/replay/fixture.js";
import { CaseKindSchema } from "../src/schemas/case.js";
import { extractJsonObject, parseDiagnosis } from "../src/stages/fix-stages.js";
import { ReplayGithub } from "../src/tools/replay-github.js";
import { DIAGNOSIS_JSON_SCHEMA, detectiveSpec } from "../src/workflow/case-workflow.js";
import { runCase } from "../src/workflow/run-case.js";
import { readLog } from "./helpers.js";

const WS = "petclinic-team";
const REPO = "petclinic-night";
const VALID = JSON.stringify({ classification: "test_failure", why: "OwnerControllerTests fails after the validation change", evidence: ["[ERROR] OwnerControllerTests"] });
const INVALID = "```json\n" + JSON.stringify({ classification: "INSUFFICIENT_DATA", why: "no log", evidence: [] }) + "\n```";
const journals: SqliteOmegaDurableTaskJournalStore[] = [];

afterEach(() => {
  journals.splice(0).forEach((j) => j.close());
});

describe("parseDiagnosis", () => {
  it("reads plain JSON, a ```json fenced block, and one object inside text", () => {
    expect(parseDiagnosis(VALID).classification).toBe("test_failure");
    expect(parseDiagnosis("```json\n" + VALID + "\n```").classification).toBe("test_failure");
    expect(parseDiagnosis(`Here is my answer: ${VALID} Hope it helps {}`).why).toMatch(/validation change/);
  });

  it("finds the first balanced object, braces inside strings included", () => {
    expect(extractJsonObject('x {"a":"}{","b":{"c":1}} y {"d":2}')).toBe('{"a":"}{","b":{"c":1}}');
    expect(extractJsonObject('{"a":"\\"}"}')).toBe('{"a":"\\"}"}');
    expect(extractJsonObject("no object here")).toBeUndefined();
    expect(extractJsonObject("{ unclosed")).toBeUndefined();
  });

  it("refuses an answer with no JSON, or with a classification outside the case kinds, in plain words", () => {
    expect(() => parseDiagnosis("I think it is flaky")).toThrow("the Detective's answer has no JSON object");
    expect(() => parseDiagnosis(INVALID)).toThrow(/classification must be one of compile_error, test_failure/);
  });
});

describe("the Detective's contract", () => {
  it("declares the Diagnosis output schema and lists the allowed classifications", () => {
    const spec = detectiveSpec("m");
    const output = (spec.metadata?.["omega"] as { framework: { output: { schema: unknown } } }).framework.output;
    expect(output.schema).toEqual(DIAGNOSIS_JSON_SCHEMA);
    expect(DIAGNOSIS_JSON_SCHEMA).toMatchObject({ required: ["classification", "why", "evidence"], additionalProperties: false });
    for (const kind of CaseKindSchema.options) {
      expect(spec.instructions).toContain(kind);
    }
  });
});

async function run(paths: Paths, turns: string[]) {
  const fixture = loadFixture(fixtureDir(WS, REPO));
  const journal = await SqliteOmegaDurableTaskJournalStore.open(paths.journal);
  journals.push(journal);
  const detective = scriptedModel({ id: "test-detective", turns });
  const github = new ReplayGithub({ file: paths.replayGithub(WS), workspaceId: WS, latencyMs: 0 });
  const payload = caseFromFixture(WS, REPO, fixture, new Date());
  const outcome = await runCase(payload, { paths, journal, github, log: new NightLog(paths, WS), fixture, detective });
  return { outcome, detective };
}

describe("an invalid Detective answer", () => {
  it("is repaired by asking once more with the error", async () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-det-")));
    const { outcome, detective } = await run(paths, [INVALID, VALID]);
    expect(outcome.status).toBe("succeeded");
    expect(detective.requests).toHaveLength(2);
    expect(JSON.stringify(detective.requests[1]?.messages)).toMatch(/classification must be one of/);
  });

  it("fails the stage plainly when the repair is still invalid, and a retry asks the Detective again", async () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-det-")));
    const first = await run(paths, [INVALID, INVALID]);
    expect(first.outcome.status).toBe("failed");
    expect(first.outcome.error).toMatch(/still not a valid diagnosis after one repair/);
    const second = await run(paths, [VALID]);
    expect(second.outcome.status).toBe("succeeded");
    expect(second.detective.requests).toHaveLength(1);
    expect(second.detective.requests[0]?.messages.some((m) => m.role === "system" && String(m.content).includes("Classify the failure"))).toBe(true);
    expect(JSON.stringify(second.detective.requests[0]?.messages)).not.toContain("It was refused");
    expect(readLog(paths, WS).some((l) => l.event === "step.retried" && l.step === "detective")).toBe(true);
  });
});
