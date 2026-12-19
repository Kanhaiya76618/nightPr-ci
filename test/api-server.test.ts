import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startApi } from "../src/api/server.js";
import { Paths } from "../src/paths.js";

let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => (server === undefined ? resolve() : server.close(() => resolve())));
  server = undefined;
});

async function start(paths: Paths): Promise<string> {
  server = await startApi(paths, 0);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function freshPaths(): Paths {
  return new Paths(mkdtempSync(path.join(tmpdir(), "nc-api-")));
}

describe("api server", () => {
  it("answers /healthz and 404 for anything else", async () => {
    const base = await start(freshPaths());
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });

  it("refuses methods other than GET", async () => {
    const base = await start(freshPaths());
    expect((await fetch(`${base}/healthz`, { method: "POST" })).status).toBe(405);
  });

  it("is ready only when the state folder is writable", async () => {
    const paths = freshPaths();
    const base = await start(paths);
    const notReady = await fetch(`${base}/readyz`);
    expect(notReady.status).toBe(503);
    mkdirSync(paths.state, { recursive: true });
    writeFileSync(paths.queue, "");
    const ready = await fetch(`${base}/readyz`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ ok: true, queue: true });
  });

  it("rejects when the port is taken", async () => {
    const base = await start(freshPaths());
    const port = Number(new URL(base).port);
    await expect(startApi(freshPaths(), port)).rejects.toThrow(/EADDRINUSE/);
  });
});
