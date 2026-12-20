import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { packageRoot } from "../src/paths.js";
import { runPlugTest } from "../src/plugtest/plug-test.js";

const FAKE_CREW = fileURLToPath(new URL("./fixtures/fake-crew.mjs", import.meta.url));

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env["NC_FAKE_CREW_MODE"];
});

function run(extra: Partial<Parameters<typeof runPlugTest>[0]> = {}) {
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  return runPlugTest({
    ...extra,
    entry: FAKE_CREW,
    configFile: path.join(packageRoot(), "nightcrawler.yml"),
    root: mkdtempSync(path.join(tmpdir(), "nc-plug-")),
    workspaceId: "petclinic-team",
    repo: "petclinic-night",
    killAt: extra.killAt ?? { stage: "verify", step: "open-draft-pr" },
  });
}

describe("runPlugTest (against a fake crew)", () => {
  it("kills mid-step, restarts, and reports one effect of each kind and no duplicates", async () => {
    const report = await run();
    expect(report).toEqual({
      ok: true,
      caseId: "280058eb0668",
      resumeLine: "Resumed case 280058eb0668 at Verify (stage 6 of 7).",
      effects: { push: 1, pr: 1, comment: 1, label: 1, merge: 1 },
      duplicates: 0,
      problems: [],
    });
  });

  it("waits for beforeKill, and fails on a problem afterCount finds (a lease or container left behind)", async () => {
    const seen: string[] = [];
    const report = await run({
      beforeKill: async (caseId) => {
        seen.push(`before ${caseId}`);
      },
      afterCount: async (caseId) => [`sandbox container c1 left behind (${caseId})`],
    });
    expect(seen).toEqual(["before 280058eb0668"]);
    expect(report.ok).toBe(false);
    expect(report.duplicates).toBe(0);
    expect(report.problems).toEqual(["sandbox container c1 left behind (280058eb0668)"]);
  });

  it("fails and counts a duplicate PR", async () => {
    process.env["NC_FAKE_CREW_MODE"] = "duplicate-pr";
    const report = await run();
    expect(report.ok).toBe(false);
    expect(report.duplicates).toBe(1);
    expect(report.effects["pr"]).toBe(2);
    expect(report.problems).toEqual(["expected 1 pr, found 2", "duplicate pr nightcrawler/280058eb0668 x2"]);
  });
});
