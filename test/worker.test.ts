import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Paths } from "../src/paths.js";
import { CaseQueue } from "../src/queue/case-queue.js";
import { caseFromFixture, fixtureDir, loadFixture } from "../src/replay/fixture.js";
import type { CasePayload } from "../src/schemas/case.js";
import { ConfigSchema } from "../src/schemas/config.js";
import { readEffects } from "../src/tools/replay-github.js";
import { runWorker } from "../src/worker/worker.js";
import { readLog, waitFor } from "./helpers.js";

const WS = "petclinic-team";
const REPO = "petclinic-night";
const config = ConfigSchema.parse({ workspaces: [{ id: WS, repos: [{ name: REPO, github: "o/petclinic" }] }] });

afterEach(() => {
  vi.restoreAllMocks();
});

function setup(payload: (paths: Paths) => CasePayload): { paths: Paths; caseId: string } {
  const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-worker-")));
  mkdirSync(paths.state, { recursive: true });
  const queue = new CaseQueue({ workspaces: config.workspaces, databasePath: paths.queue });
  const p = payload(paths);
  queue.enqueue(p);
  queue.close();
  return { paths, caseId: p.caseId };
}

function stateOf(paths: Paths, caseId: string): string | undefined {
  const queue = new CaseQueue({ workspaces: config.workspaces, databasePath: paths.queue });
  try {
    return queue.list().find((i) => i.idempotencyKey === caseId)?.state;
  } finally {
    queue.close();
  }
}

describe("runWorker", () => {
  it("leases a recorded case, runs it to the end and completes it", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const { paths, caseId } = setup(() => caseFromFixture(WS, REPO, loadFixture(fixtureDir(WS, REPO)), new Date()));
    const running = runWorker({ paths, config, workerId: "h-w1" });
    await waitFor(() => readLog(paths, WS).some((l) => l.event === "case.completed"));
    writeFileSync(paths.stopFile, "stop\n");
    await running;

    expect(stateOf(paths, caseId)).toBe("done");
    const lines = readLog(paths, WS);
    expect(lines.find((l) => l.event === "case.leased")).toMatchObject({ agent: "h-w1", detail: "attempt 1" });
    const meta = JSON.parse(lines.find((l) => l.event === "case.meta")?.detail ?? "{}") as Record<string, unknown>;
    expect(meta).toMatchObject({ kind: expect.any(String), attempt: 1, maxAttempts: 3, model: "nc-replay-detective" });
    expect(meta["repo"]).toEqual(expect.any(String));
    expect(readFileSync(path.join(paths.caseDir(WS, caseId), "failing-output.txt"), "utf8").length).toBeGreaterThan(0);
    const effects = lines.filter((l) => l.event === "github.effect").map((l) => `${l.stage}/${l.step}`);
    expect(effects).toEqual(["verify/push", "verify/open-draft-pr", "verify/update-pr-body", "deliver/comment", "deliver/add-label", "deliver/merge-night-integration"]);
    expect(readEffects(paths.replayGithub(WS))).toHaveLength(6);
  });

  it("parks a live case it can't run in Needs you instead of retrying it", async () => {
    const { paths, caseId } = setup(() => ({
      caseId: "0123456789ab", workspaceId: WS, repo: REPO, kind: "test_failure", title: "live", night: "2026-12-19",
    }));
    const running = runWorker({ paths, config, workerId: "h-w1" });
    await waitFor(() => readLog(paths, WS).some((l) => l.event === "case.needs_person") && stateOf(paths, caseId) !== "leased");
    writeFileSync(paths.stopFile, "stop\n");
    await running;

    const queue = new CaseQueue({ workspaces: config.workspaces, databasePath: paths.queue });
    const item = queue.list().find((i) => i.idempotencyKey === caseId);
    queue.close();
    expect(item?.attempts).toBe(1);
    expect(item?.state).not.toBe("queued");
    expect(item?.lastError).toMatch(/only under nightcrawler start --live/);
  });

  it("exits at once when state/STOP exists", async () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-worker-")));
    mkdirSync(paths.state, { recursive: true });
    writeFileSync(paths.stopFile, "stop\n");
    await expect(runWorker({ paths, config, workerId: "h-w1" })).resolves.toBeUndefined();
  });
});
