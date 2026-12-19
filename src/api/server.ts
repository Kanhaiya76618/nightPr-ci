import { accessSync, constants, existsSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { hostLog } from "../log/night-log.js";
import type { Paths } from "../paths.js";

/**
 * The API process. In M1 it serves health checks only; the read model, SSE and control endpoints arrive in
 * M3. It never does heavy work and never calls GitHub or a model.
 */
export function startApi(paths: Paths, port: number): Promise<Server> {
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (req.method !== "GET") {
      res.writeHead(405).end();
      return;
    }
    if (url === "/healthz") {
      json(res, 200, { ok: true });
    } else if (url === "/readyz") {
      const ready = stateWritable(paths);
      json(res, ready ? 200 : 503, { ok: ready, queue: existsSync(paths.queue) });
    } else {
      json(res, 404, { error: "not found" });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      hostLog(paths).write({ agent: "api", event: "api.listening", detail: `http://127.0.0.1:${address.port}` });
      resolve(server);
    });
  });
}

export async function runApi(paths: Paths, port: number): Promise<void> {
  const server = await startApi(paths, port);
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      server.close(() => resolve());
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  });
}

function stateWritable(paths: Paths): boolean {
  try {
    accessSync(paths.state, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}
