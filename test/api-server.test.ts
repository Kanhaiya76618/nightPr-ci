import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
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
    expect((await app.inject({ url: "/api/crew", headers: { authorization: "Bearer tok-a" } })).json()).toEqual({ stopping: false });
    expect((await app.inject({ url: "/api/crew", headers: { authorization: "Bearer nope" } })).statusCode).toBe(200);
    const res = await app.inject({ method: "POST", url: "/api/ws/team-a/stop", headers: { authorization: "Bearer tok-a" } });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ ok: true, stopping: true });
    expect(existsSync(paths.stopFile)).toBe(true);
    expect((await app.inject({ url: "/api/crew", headers: { authorization: "Bearer tok-a" } })).json()).toEqual({ stopping: true });
    expect((await app.inject({ method: "POST", url: "/api/ws/team-a/cases", headers: { authorization: "Bearer tok-a" } })).statusCode).toBe(405);
  });

  it("serves a case's saved Witness run and streams it live, for that workspace's case only", async () => {
    const paths = freshPaths();
    seed(paths);
    const file = paths.witnessJournal("team-a", "aaaaaaaaaaaa");
    mkdirSync(path.dirname(file), { recursive: true });
    const base = { workspaceId: "team-a", caseId: "aaaaaaaaaaaa", label: "after", journey: "find-owner" };
    writeFileSync(file, [
      { kind: "run", ...base, ts: 1, runId: "r1", viewport: { width: 1280, height: 720 } },
      { kind: "frame", ...base, ts: 2, file: "frames/after/find-owner/2.jpg" },
      { kind: "action", ...base, ts: 3, step: 1, url: "http://app:8080/owners/find", action: "goto", result: "pass" },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    app = await startApi(paths, 0, auth);
    const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const headers = { authorization: "Bearer tok-a" };
    const saved = await fetch(`${url}/api/ws/team-a/cases/aaaaaaaaaaaa/witness`, { headers });
    expect(saved.status).toBe(200);
    const run = (await saved.json()) as { frames: { url: string }[]; actions: { url: string }[] };
    expect(run.frames.map((f) => f.url)).toEqual(["/api/ws/team-a/cases/aaaaaaaaaaaa/frames/after/find-owner/2.jpg"]);
    expect(run.actions.map((a) => a.url)).toEqual(["http://app:8080/owners/find"]);

    for (const bad of ["/api/ws/team-b/cases/bbbbbbbbbbbb/witness/live", "/api/ws/team-a/cases/bbbbbbbbbbbb/witness/live", "/api/ws/team-a/cases/bbbbbbbbbbbb/witness", "/api/ws/team-a/cases/x/witness"]) {
      expect((await fetch(`${url}${bad}`, { headers })).status).toBe(404);
    }
    expect((await fetch(`${url}/api/ws/team-a/cases/aaaaaaaaaaaa/witness/live`)).status).toBe(404);

    const controller = new AbortController();
    const live = await fetch(`${url}/api/ws/team-a/cases/aaaaaaaaaaaa/witness/live`, { headers, signal: controller.signal });
    expect(live.headers.get("content-type")).toBe("text/event-stream");
    const reader = live.body!.getReader();
    let text = "";
    while (!text.includes("event: action")) {
      const { value } = await reader.read();
      text += new TextDecoder().decode(value);
    }
    controller.abort();
    expect(text).toContain("event: run");
    expect(text).toContain('event: frame\ndata: {"ts":2,"url":"/api/ws/team-a/cases/aaaaaaaaaaaa/frames/after/find-owner/2.jpg","label":"after","journey":"find-owner"}');
    expect(text).not.toContain("/9j/");
  });

  it("serves each case's repository, branch, commit, CI run, attempt and model, merged from case.meta lines", async () => {
    const paths = freshPaths();
    seed(paths);
    const db = openReadModel(paths);
    const sha = "a4a22c5".padEnd(40, "0");
    applyLine(db, line("team-a", "aaaaaaaaaaaa", { event: "case.meta", detail: JSON.stringify({ repo: "petclinic-night", github: "o/petclinic", kind: "unknown", ref: "night-integration", attempt: 1, maxAttempts: 10, model: "openai:m", ciRunId: 77 }) }));
    applyLine(db, line("team-a", "aaaaaaaaaaaa", { event: "case.meta", detail: JSON.stringify({ sha, subject: "Tighten owner validation", attempt: 3 }) }));
    applyLine(db, line("team-a", "aaaaaaaaaaaa", { event: "case.meta", detail: "{not json" }));
    db.close();
    app = buildApi(paths, auth);
    const headers = { authorization: "Bearer tok-a" };
    const detail = (await app.inject({ url: "/api/ws/team-a/cases/aaaaaaaaaaaa", headers })).json() as Record<string, unknown>;
    expect(detail).toMatchObject({ repo: "petclinic-night", github: "o/petclinic", ref: "night-integration", sha, subject: "Tighten owner validation", attempt: 3, maxAttempts: 10, model: "openai:m", ciRunId: 77, title: "Owner tests fail" });
    const list = (await app.inject({ url: "/api/ws/team-a/cases", headers })).json() as { cases: Record<string, unknown>[] };
    expect(list.cases[0]).toMatchObject({ repo: "petclinic-night", attempt: 3 });
  });

  it("lets a case that ended without a fix restart, as the page offers", async () => {
    const paths = freshPaths();
    seed(paths);
    const db = openReadModel(paths);
    applyLine(db, line("team-a", "dddddddddddd", { event: "case.meta", detail: JSON.stringify({ ending: "not_reproduced", endingWhy: "could not reproduce: all test runs passed" }) }));
    applyLine(db, line("team-a", "dddddddddddd", { event: "case.completed" }));
    db.close();
    app = buildApi(paths, auth);
    const res = await app.inject({ method: "POST", url: "/api/ws/team-a/cases/dddddddddddd/restart", headers: { authorization: "Bearer tok-a" }, payload: { stage: "reproduce" } });
    expect(res.statusCode).toBe(202);
  });

  it("serves the case's failing test output as text, for that workspace's case only", async () => {
    const paths = freshPaths();
    seed(paths);
    app = buildApi(paths, auth);
    const headers = { authorization: "Bearer tok-a" };
    expect((await app.inject({ url: "/api/ws/team-a/cases/aaaaaaaaaaaa/output", headers })).statusCode).toBe(404);
    mkdirSync(paths.caseDir("team-a", "aaaaaaaaaaaa"), { recursive: true });
    writeFileSync(path.join(paths.caseDir("team-a", "aaaaaaaaaaaa"), "failing-output.txt"), "[ERROR] Tests run: 1, Failures: 1\n");
    const res = await app.inject({ url: "/api/ws/team-a/cases/aaaaaaaaaaaa/output", headers });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/plain/);
    expect(res.body).toContain("Failures: 1");
    expect((await app.inject({ url: "/api/ws/team-b/cases/bbbbbbbbbbbb/output", headers })).statusCode).toBe(404);
  });

  it("writes a restart request for a failed, Needs-you or finished case of the token's workspace only", async () => {
    const paths = freshPaths();
    seed(paths);
    const db = openReadModel(paths);
    applyLine(db, line("team-a", "aaaaaaaaaaaa", { event: "case.needs_person", detail: "Ran out of attempts" }));
    applyLine(db, line("team-a", "cccccccccccc", { event: "stage.started", stage: "reproduce" }));
    applyLine(db, line("team-a", "dddddddddddd", { event: "case.completed" }));
    db.close();
    app = buildApi(paths, envAuth({ NC_API_TOKENS: "tok-a=team-a", NC_PUBLIC_WORKSPACES: "team-b" }));
    const post = (url: string, body: unknown, token = "tok-a") => app!.inject({ method: "POST", url, headers: { authorization: `Bearer ${token}` }, payload: body as object });
    const ok = await post("/api/ws/team-a/cases/aaaaaaaaaaaa/restart", { stage: "reproduce" });
    expect(ok.statusCode).toBe(202);
    expect(ok.json()).toEqual({ ok: true, requested: true });
    expect(readdirSync(paths.controlDir("team-a"))).toHaveLength(1);
    expect((await post("/api/ws/team-a/cases/dddddddddddd/restart", { stage: "reproduce" })).statusCode).toBe(202);
    expect(readdirSync(paths.controlDir("team-a"))).toHaveLength(2);
    expect((await post("/api/ws/team-a/cases/cccccccccccc/restart", { stage: "reproduce" })).json()).toEqual({ error: "case cccccccccccc is running; only a case that is not queued or running can restart" });
    expect((await post("/api/ws/team-a/cases/cccccccccccc/restart", { stage: "reproduce" })).statusCode).toBe(409);
    expect((await post("/api/ws/team-b/cases/bbbbbbbbbbbb/restart", { stage: "reproduce" })).statusCode).toBe(404);
    expect((await post("/api/ws/team-a/cases/bbbbbbbbbbbb/restart", { stage: "reproduce" })).statusCode).toBe(404);
    expect((await post("/api/ws/team-a/cases/aaaaaaaaaaaa/restart", { stage: "dance" })).statusCode).toBe(400);
    expect((await post("/api/ws/team-a/cases/aaaaaaaaaaaa/restart", { stage: "reproduce", workspaceId: "team-b" })).statusCode).toBe(400);
    expect((await post("/api/ws/team-a/cases/aaaaaaaaaaaa/restart", { stage: "reproduce" }, "nope")).statusCode).toBe(404);
    expect(readdirSync(paths.controlDir("team-a"))).toHaveLength(2);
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
