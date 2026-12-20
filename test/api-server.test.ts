import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApi, envAuth, startApi } from "../src/api/server.js";
import type { LogLine } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { applyLine, openReadModel } from "../src/store/read-model.js";

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(paths: Paths): Promise<string> {
  app = await startApi(paths, 0, envAuth({}));
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

function freshPaths(): Paths {
  return new Paths(mkdtempSync(path.join(tmpdir(), "nc-api-")));
}

function line(ws: string, caseId: string, over: Partial<LogLine>): LogLine {
  return {
    ts: "2026-12-19T22:00:00.000Z", ws, night: "2026-12-19", caseId, agent: "x", stage: null, step: null,
    event: "step.finished", detail: "", costUsd: 0, idempotentSkip: false, resumed: false, ...over,
  };
}

function seed(paths: Paths): void {
  const db = openReadModel(paths);
  applyLine(db, line("team-a", "aaaaaaaaaaaa", { event: "case.enqueued", detail: "Owner tests fail" }));
  applyLine(db, line("team-a", "aaaaaaaaaaaa", { event: "stage.started", stage: "trigger" }));
  applyLine(db, line("team-a", "aaaaaaaaaaaa", { event: "narrate", stage: "trigger", what: "Opened", why: "fingerprint", detail: "Opened" }));
  applyLine(db, line("team-a", "aaaaaaaaaaaa", { event: "stage.finished", stage: "trigger", detail: "done" }));
  applyLine(db, line("team-b", "bbbbbbbbbbbb", { event: "case.enqueued", detail: "Secret case" }));
  db.close();
}

const auth = envAuth({ NC_API_TOKENS: "tok-a=team-a", NC_PUBLIC_WORKSPACES: "" });

describe("api server", () => {
  it("answers /healthz and 404 for unknown paths", async () => {
    const base = await start(freshPaths());
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    expect((await fetch(`${base}/api/nope`)).status).toBe(404);
  });

  it("serves the UI's index for app routes when the UI is built", async () => {
    app = buildApi(freshPaths(), envAuth({}));
    const res = await app.inject({ url: "/some/app/route" });
    expect([200, 404]).toContain(res.statusCode);
    if (res.statusCode === 200) {
      expect(res.headers["content-type"]).toMatch(/text\/html/);
    }
  });

  it("refuses methods other than GET", async () => {
    const base = await start(freshPaths());
    expect((await fetch(`${base}/healthz`, { method: "POST" })).status).toBe(405);
  });

  it("writes only the existing stop request, for a token holder of the workspace, never a public reader", async () => {
    const paths = freshPaths();
    seed(paths);
    app = buildApi(paths, envAuth({ NC_API_TOKENS: "tok-a=team-a", NC_PUBLIC_WORKSPACES: "team-b" }));
    expect((await app.inject({ method: "POST", url: "/api/ws/team-b/stop" })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/ws/team-a/stop" })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/ws/team-b/stop", headers: { authorization: "Bearer tok-a" } })).statusCode).toBe(404);
    expect(existsSync(paths.stopFile)).toBe(false);
    const res = await app.inject({ method: "POST", url: "/api/ws/team-a/stop", headers: { authorization: "Bearer tok-a" } });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ ok: true, stopping: true });
    expect(existsSync(paths.stopFile)).toBe(true);
    expect((await app.inject({ method: "POST", url: "/api/ws/team-a/cases", headers: { authorization: "Bearer tok-a" } })).statusCode).toBe(405);
  });

  it("is ready only when the state folder is writable", async () => {
    const paths = freshPaths();
    app = buildApi(paths, envAuth({}));
    expect((await app.inject({ url: "/readyz" })).statusCode).toBe(503);
    mkdirSync(paths.state, { recursive: true });
    writeFileSync(paths.queue, "");
    const ready = await app.inject({ url: "/readyz" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ ok: true, queue: true });
  });

  it("rejects when the port is taken", async () => {
    const base = await start(freshPaths());
    await expect(startApi(freshPaths(), Number(new URL(base).port))).rejects.toThrow(/EADDRINUSE/);
  });

  it("lists cases and a case with its seven stages and narration, for the token's workspace", async () => {
    const paths = freshPaths();
    seed(paths);
    app = buildApi(paths, auth);
    const headers = { authorization: "Bearer tok-a" };
    expect((await app.inject({ url: "/api/workspaces", headers })).json()).toEqual({ workspaces: ["team-a"] });
    const list = (await app.inject({ url: "/api/ws/team-a/cases", headers })).json() as { cases: { caseId: string; title: string }[] };
    expect(list.cases.map((c) => [c.caseId, c.title])).toEqual([["aaaaaaaaaaaa", "Owner tests fail"]]);
    const detail = (await app.inject({ url: "/api/ws/team-a/cases/aaaaaaaaaaaa", headers })).json() as {
      stages: { stage: string; status: string; why: string }[];
      narration: LogLine[];
    };
    expect(detail.stages).toHaveLength(7);
    expect(detail.stages[0]).toEqual({ stage: "trigger", status: "done", why: "fingerprint" });
    expect(detail.stages[1]?.status).toBe("pending");
    expect(detail.narration.map((n) => n.what)).toEqual(["Opened"]);
  });

  it("answers 404 for another workspace's data and for no token", async () => {
    const paths = freshPaths();
    seed(paths);
    app = buildApi(paths, auth);
    const headers = { authorization: "Bearer tok-a" };
    expect((await app.inject({ url: "/api/ws/team-b/cases", headers })).statusCode).toBe(404);
    expect((await app.inject({ url: "/api/ws/team-b/cases/bbbbbbbbbbbb", headers })).statusCode).toBe(404);
    expect((await app.inject({ url: "/api/ws/team-a/cases/bbbbbbbbbbbb", headers })).statusCode).toBe(404);
    expect((await app.inject({ url: "/api/ws/team-a/cases" })).statusCode).toBe(404);
  });

  it("streams events over SSE after Last-Event-ID", async () => {
    const paths = freshPaths();
    seed(paths);
    app = await startApi(paths, 0, auth);
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const controller = new AbortController();
    const res = await fetch(`${base}/api/ws/team-a/events`, {
      headers: { authorization: "Bearer tok-a", "last-event-id": "1" },
      signal: controller.signal,
    });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    let text = "";
    while (!text.includes("id: 4")) {
      const { value } = await reader.read();
      text += new TextDecoder().decode(value);
    }
    controller.abort();
    expect(text).not.toContain("id: 1\n");
    expect(text).toContain("event: narrate");
    expect(text).not.toContain("team-b");
  });
});
