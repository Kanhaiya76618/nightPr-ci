import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApi, envAuth, startApi } from "../src/api/server.js";
import type { LogLine } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { applyLine, openReadModel } from "../src/store/read-model.js";

const WS = "team-a";
const CASE = "aaaaaaaaaaaa";
const URL_PATH = `/api/ws/${WS}/cases/${CASE}/frames/after/add-pet/1000.jpg`;
const auth = envAuth({ NC_API_TOKENS: "tok-a=team-a;tok-b=team-b" });
let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

function seeded(): Paths {
  const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-frames-")));
  const dir = path.join(paths.evidence(WS, CASE), "frames/after/add-pet");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "1000.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  writeFileSync(path.join(paths.evidence(WS, CASE), "secret.txt"), "not evidence");
  const db = openReadModel(paths);
  const base: LogLine = { ts: "2026-12-19T22:00:00.000Z", ws: WS, night: "2026-12-19", caseId: CASE, agent: "Witness", stage: "verify", step: "witness-after-add-pet",
    event: "case.enqueued", detail: "Owner page fails", costUsd: 0, idempotentSkip: false, resumed: false };
  applyLine(db, base);
  applyLine(db, { ...base, ts: "2026-12-19T22:00:01.000Z", event: "witness.frame", detail: URL_PATH });
  db.close();
  return paths;
}

describe("Witness frames over the API", () => {
  it("serves frames as cached static files to the workspace's readers only", async () => {
    app = buildApi(seeded(), auth);
    const ok = await app.inject({ url: URL_PATH, headers: { authorization: "Bearer tok-a" } });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["content-type"]).toBe("image/jpeg");
    expect(ok.headers["cache-control"]).toContain("max-age");
    expect(ok.rawPayload.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect((await app.inject({ url: URL_PATH, headers: { authorization: "Bearer tok-b" } })).statusCode).toBe(404);
    expect((await app.inject({ url: URL_PATH })).statusCode).toBe(404);
  });

  it("refuses anything outside the case's frames and evidence files", async () => {
    app = buildApi(seeded(), auth);
    const h = { authorization: "Bearer tok-a" };
    for (const bad of [
      `/api/ws/${WS}/cases/${CASE}/frames/..%2F..%2Fsecret.txt`,
      `/api/ws/${WS}/cases/${CASE}/frames/after/add-pet/1000.txt`,
      `/api/ws/${WS}/cases/ZZZ/frames/after/add-pet/1000.jpg`,
      `/api/ws/${WS}/cases/${CASE}/evidence/secret.txt`,
    ]) {
      expect((await app.inject({ url: bad, headers: h })).statusCode, bad).toBe(404);
    }
  });

  it("lists a case's frames with its detail, and the SSE stream sends frame URLs, never image bytes", async () => {
    const paths = seeded();
    app = await startApi(paths, 0, auth);
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const detail = (await (await fetch(`${base}/api/ws/${WS}/cases/${CASE}`, { headers: { authorization: "Bearer tok-a" } })).json()) as { frames: unknown[] };
    expect(detail.frames).toEqual([{ ts: "2026-12-19T22:00:01.000Z", url: URL_PATH, label: "after", journey: "add-pet" }]);
    const controller = new AbortController();
    const res = await fetch(`${base}/api/ws/${WS}/events`, { headers: { authorization: "Bearer tok-a" }, signal: controller.signal });
    const reader = res.body!.getReader();
    let text = "";
    while (!text.includes("event: frame")) {
      text += new TextDecoder().decode((await reader.read()).value);
    }
    controller.abort();
    const frame = text.split("\n\n").find((f) => f.includes("event: frame")) ?? "";
    const data = JSON.parse(frame.split("\n").find((l) => l.startsWith("data: "))!.slice(6)) as Record<string, unknown>;
    expect(data).toEqual({ caseId: CASE, ts: "2026-12-19T22:00:01.000Z", url: URL_PATH });
    expect(frame).not.toContain("/9j/");
  });
});
