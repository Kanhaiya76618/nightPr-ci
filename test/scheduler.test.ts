import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWorkQueue } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { writeRunNow } from "../src/control/requests.js";
import { Paths } from "../src/paths.js";
import { CaseQueue } from "../src/queue/case-queue.js";
import { pollWorkspace, runScheduler } from "../src/schedule/scheduler.js";
import { ConfigSchema, type WorkspaceConfig } from "../src/schemas/config.js";
import { readLog } from "./helpers.js";

const config = ConfigSchema.parse({
  workspaces: [
    { id: "petclinic-team", repos: [{ name: "petclinic-night", github: "o/petclinic" }, { name: "no-fixture", github: "o/x" }] },
  ],
});
const ws = config.workspaces[0] as WorkspaceConfig;

function setup(): { paths: Paths; queue: CaseQueue } {
  const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-sched-")));
  const queue = new CaseQueue({ workspaces: config.workspaces, queue: createWorkQueue({}) });
  return { paths, queue };
}

function files(paths: Paths): string[] {
  return readdirSync(paths.controlDir(ws.id)).map((f) => f.replace(/^.*\.json/, ".json"));
}

describe("scheduler pollWorkspace", () => {
  it("queues the recorded case once, and a repeat request is a dedupe", () => {
    const { paths, queue } = setup();
    writeRunNow(paths, ws.id, "petclinic-night", new Date(1_000));
    pollWorkspace(paths, queue, ws);
    writeRunNow(paths, ws.id, "petclinic-night", new Date(2_000));
    pollWorkspace(paths, queue, ws);
    expect(queue.list("queued")).toHaveLength(1);
    expect(files(paths)).toEqual([".json.done", ".json.done"]);
    const events = readLog(paths, ws.id).map((l) => l.event);
    expect(events).toEqual(["case.enqueued", "narrate", "case.deduped", "narrate"]);
  });

  it("rejects unknown repos, repos without a recorded case and broken requests", () => {
    const { paths, queue } = setup();
    writeRunNow(paths, ws.id, "missing-repo", new Date(1_000));
    writeRunNow(paths, ws.id, "no-fixture", new Date(2_000));
    writeFileSync(path.join(paths.controlDir(ws.id), "3-broken.json"), "{");
    pollWorkspace(paths, queue, ws);
    expect(queue.list()).toHaveLength(0);
    expect(files(paths)).toEqual([".json.rejected", ".json.rejected", ".json.rejected"]);
    expect(readLog(paths, ws.id).every((l) => l.event === "control.rejected")).toBe(true);
  });

  it("rejects a request it cannot enqueue", () => {
    const { paths } = setup();
    const closed = new CaseQueue({ workspaces: config.workspaces, queue: createWorkQueue({}) });
    const broken = Object.assign(closed, { enqueue: () => { throw new Error("queue is down"); } });
    writeRunNow(paths, ws.id, "petclinic-night");
    pollWorkspace(paths, broken, ws);
    expect(files(paths)).toEqual([".json.rejected"]);
    expect(readLog(paths, ws.id).at(-1)).toMatchObject({ event: "control.failed", detail: "queue is down" });
  });
});

describe("runScheduler", () => {
  it("returns at once when state/STOP exists", async () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-sched-")));
    mkdirSync(paths.state, { recursive: true });
    writeFileSync(paths.stopFile, "stop\n");
    await expect(runScheduler({ paths, config })).resolves.toBeUndefined();
  });

  it("polls every workspace until STOP appears", async () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-sched-")));
    mkdirSync(paths.state, { recursive: true });
    writeRunNow(paths, ws.id, "petclinic-night");
    const running = runScheduler({ paths, config });
    await new Promise((resolve) => setTimeout(resolve, 300));
    writeFileSync(paths.stopFile, "stop\n");
    await running;
    const queue = new CaseQueue({ workspaces: config.workspaces, databasePath: paths.queue });
    expect(queue.list("queued")).toHaveLength(1);
    queue.close();
  });
});
