import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { hostLog, type LogLine } from "../log/night-log.js";
import { z } from "zod";
import { LoginService, loginWarnings } from "../auth/login.js";
import { bearerToken, loginRoutes } from "../auth/routes.js";
import { sleep, warn } from "../cli/output.js";
import { API_PORT_RETRY_MS } from "../constants.js";
import { writeRestartFrom } from "../control/requests.js";
import { RESTART_RULE } from "../control/restart.js";
import { CaseIdSchema, STAGES } from "../schemas/case.js";
import { packageRoot, type Paths } from "../paths.js";
import { IdSchema } from "../schemas/config.js";
import { ENDED_STATUSES } from "../store/case-ending.js";
import { eventsAfter, getCase, listCases, MAX_PAGE, openReadModel } from "../store/read-model.js";
import { outputRoute, witnessRoutes, type CaseOf } from "./witness-routes.js";

/** SSE: how often the stream looks for new rows, and the heartbeat. */
const SSE_POLL_MS = 500;
const SSE_HEARTBEAT_MS = 15_000;

export interface ApiAuth {
  /** Workspaces the request may read: from its token, never from the URL or body alone. */
  workspacesFor(req: FastifyRequest): ReadonlySet<string>;
  /** Workspaces whose token may ask the crew to stop (a public reader never can). */
  controlsFor?(req: FastifyRequest): ReadonlySet<string>;
  /** Sign-in by email code (its routes exist only when this is set). */
  readonly login?: LoginService;
}

/**
 * Tokens from `NC_API_TOKENS` (`token=ws1,ws2;token2=ws3`) plus `NC_PUBLIC_WORKSPACES` (a read-only demo
 * workspace anyone may see). With `login`, a session token from an email code works in the same header, for that
 * email's workspaces only. A workspace the caller can't read answers 404, as if it didn't exist.
 */
export function envAuth(env: NodeJS.ProcessEnv = process.env, login?: LoginService): ApiAuth {
  const tokens = new Map<string, string[]>();
  for (const pair of (env["NC_API_TOKENS"] ?? "").split(";")) {
    const eq = pair.indexOf("=");
    if (eq > 0) {
      tokens.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).split(",").map((w) => w.trim()).filter((w) => w !== ""));
    }
  }
  const pub = (env["NC_PUBLIC_WORKSPACES"] ?? "").split(",").map((w) => w.trim()).filter((w) => w !== "");
  const granted = (req: FastifyRequest): readonly string[] => {
    const token = bearerToken(req);
    return tokens.get(token) ?? login?.workspacesOf(token) ?? [];
  };
  return {
    ...(login === undefined ? {} : { login }),
    workspacesFor: (req) => new Set([...pub, ...granted(req)]),
    controlsFor: (req) => new Set(granted(req)),
  };
}

/** The workspace in the path, if the caller may read it; otherwise a 404 is sent and undefined returned. */
function workspaceOf(auth: ApiAuth, req: FastifyRequest<{ Params: { ws: string } }>, reply: FastifyReply): string | undefined {
  const ws = req.params.ws;
  if (!IdSchema.safeParse(ws).success || !auth.workspacesFor(req).has(ws)) {
    void reply.code(404).send({ error: "not found" });
    return undefined;
  }
  return ws;
}

function stateWritable(paths: Paths): boolean {
  try {
    accessSync(paths.state, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function probeRoutes(app: FastifyInstance, paths: Paths): void {
  app.get("/healthz", async () => ({ ok: true }));
  app.get("/readyz", async (_req, reply) => {
    const ready = stateWritable(paths);
    return reply.code(ready ? 200 : 503).send({ ok: ready, queue: existsSync(paths.queue) });
  });
}

/**
 * The API: reads the projected read model only (never git, Docker, Tirion, a model or a GitHub write), serves
 * one SSE stream per tab with `Last-Event-ID` resume, and the built UI.
 */
export function buildApi(paths: Paths, auth: ApiAuth = envAuth(process.env, new LoginService({ paths, env: process.env }))): FastifyInstance {
  const app = Fastify({ logger: false });
  let db: DatabaseSync | undefined;
  const model = (): DatabaseSync => (db ??= openReadModel(paths, true));
  app.addHook("onClose", async () => {
    db?.close();
    auth.login?.close();
  });

  probeRoutes(app, paths);
  app.get("/api/workspaces", async (req) => ({ workspaces: [...auth.workspacesFor(req)].sort((a, b) => a.localeCompare(b)) }));
  app.get<{ Params: { ws: string }; Querystring: { limit?: string; offset?: string } }>("/api/ws/:ws/cases", async (req, reply) => {
    const ws = workspaceOf(auth, req, reply);
    if (ws === undefined) {
      return reply;
    }
    const limit = Math.min(Number(req.query.limit ?? 50) || 50, MAX_PAGE);
    return { cases: listCases(model(), ws, limit, Number(req.query.offset ?? 0) || 0) };
  });
  app.get<{ Params: { ws: string; caseId: string } }>("/api/ws/:ws/cases/:caseId", async (req, reply) => {
    const ws = workspaceOf(auth, req, reply);
    if (ws === undefined) {
      return reply;
    }
    const found = getCase(model(), ws, req.params.caseId);
    return found === undefined ? reply.code(404).send({ error: "not found" }) : found;
  });
  evidenceRoutes(app, paths, auth);
  app.get<{ Params: { ws: string; night: string } }>("/api/ws/:ws/reports/:night", async (req, reply) => {
    const ws = workspaceOf(auth, req, reply);
    if (ws === undefined) {
      return reply;
    }
    const night = req.params.night;
    const file = /^\d{4}-\d{2}-\d{2}$/.test(night) ? paths.report(ws, night) : "";
    return file !== "" && existsSync(file) ? reply.type("text/markdown").send(readFileSync(file, "utf8")) : reply.code(404).send({ error: "not found" });
  });
  app.get<{ Params: { ws: string }; Querystring: { after?: string } }>("/api/ws/:ws/events", (req, reply) => {
    const ws = workspaceOf(auth, req, reply);
    if (ws !== undefined) {
      streamEvents(req, reply, model(), ws, () => auth.workspacesFor(req).has(ws));
    }
  });
  controlRoutes(app, paths, auth, model);
  witnessRoutes(app, paths, caseOf(auth, model));
  outputRoute(app, paths, caseOf(auth, model));
  serveUi(app);
  app.setNotFoundHandler((req, reply) => reply.code(req.method === "GET" ? 404 : 405).send({ error: req.method === "GET" ? "not found" : "read-only API" }));
  return app;
}

/** A case of a workspace the caller may read, or a 404 (bad id, another workspace's case, no such case). */
function caseOf(auth: ApiAuth, model: () => DatabaseSync): CaseOf {
  return (req, reply) => {
    const ws = workspaceOf(auth, req, reply);
    if (ws === undefined) {
      return undefined;
    }
    const caseId = req.params.caseId;
    if (!CaseIdSchema.safeParse(caseId).success || getCase(model(), ws, caseId) === undefined) {
      void reply.code(404).send({ error: "not found" });
      return undefined;
    }
    return { ws, caseId, stillAllowed: () => auth.workspacesFor(req).has(ws) };
  };
}

/**
 * The one write the API allows: the existing stop control request (`state/STOP`, the file `nightcrawler stop`
 * writes). Workers finish their current step and exit. Only a token holder of the workspace may ask.
 */
function stopRoute(app: FastifyInstance, paths: Paths, auth: ApiAuth): void {
  // Crew state for Glim's desk: whether the stop request is pending. Readers of any workspace may ask.
  app.get("/api/crew", async (req, reply) => (auth.workspacesFor(req).size === 0
    ? reply.code(404).send({ error: "not found" })
    : { stopping: existsSync(paths.stopFile) }));
  app.post<{ Params: { ws: string } }>("/api/ws/:ws/stop", async (req, reply) => {
    const ws = req.params.ws;
    if (!IdSchema.safeParse(ws).success || auth.controlsFor?.(req).has(ws) !== true) {
      return reply.code(404).send({ error: "not found" });
    }
    mkdirSync(paths.state, { recursive: true });
    writeFileSync(paths.stopFile, `${new Date().toISOString()} stop requested from the UI for ${ws}\n`);
    hostLog(paths).write({ agent: "api", event: "stop.requested", detail: `stop everything, asked from the UI by a ${ws} token` });
    return reply.code(202).send({ ok: true, stopping: true });
  });
}

/** The API's only writes: control requests the crew picks up (stop, restart-from), and sign-in sessions. */
function controlRoutes(app: FastifyInstance, paths: Paths, auth: ApiAuth, model: () => DatabaseSync): void {
  if (auth.login !== undefined) {
    loginRoutes(app, auth.login);
  }
  stopRoute(app, paths, auth);
  restartRoute(app, paths, auth, model);
}

const RestartBodySchema = z.strictObject({ stage: z.enum(STAGES) });
const RESTARTABLE: ReadonlySet<string> = new Set(["failed", "needs_person", "done", ...ENDED_STATUSES]);

/**
 * Restart a failed, Needs-you or finished case from a stage (never a queued or running one): writes the existing `restart-from` control request, which the
 * crew's scheduler picks up. The workspace and case come from the path and the token, never the body (the body
 * names only the stage; any other field is refused).
 */
function restartRoute(app: FastifyInstance, paths: Paths, auth: ApiAuth, model: () => DatabaseSync): void {
  app.post<{ Params: { ws: string; caseId: string } }>("/api/ws/:ws/cases/:caseId/restart", async (req, reply) => {
    const { ws, caseId } = req.params;
    const found = IdSchema.safeParse(ws).success && auth.controlsFor?.(req).has(ws) === true && CaseIdSchema.safeParse(caseId).success
      ? getCase(model(), ws, caseId)
      : undefined;
    if (found === undefined) {
      return reply.code(404).send({ error: "not found" });
    }
    const body = RestartBodySchema.safeParse(req.body);
    if (!body.success) {
      return reply.code(400).send({ error: `name one stage: ${STAGES.join(", ")}` });
    }
    if (!RESTARTABLE.has(found.status)) {
      const why = found.status === "running" ? "is running" : "is waiting to run";
      return reply.code(409).send({ error: `case ${caseId} ${why}; ${RESTART_RULE}` });
    }
    writeRestartFrom(paths, ws, caseId, body.data.stage);
    hostLog(paths).write({ agent: "api", event: "restart.requested", detail: `restart ${ws}/${caseId} from ${body.data.stage}, asked from the UI` });
    return reply.code(202).send({ ok: true, requested: true });
  });
}

/** Witness evidence a page may load: frames, screenshots, videos and traces. Nothing else is served. */
const EVIDENCE_TYPES: Readonly<Record<string, string>> = {
  ".jpg": "image/jpeg", ".png": "image/png", ".webm": "video/webm", ".zip": "application/zip",
};
/** Evidence never changes once written (same path = same run), so browsers may cache it. */
const EVIDENCE_CACHE = "private, max-age=86400, immutable";

/** Witness frames and evidence files as static files, for the workspace's readers only. */
function evidenceRoutes(app: FastifyInstance, paths: Paths, auth: ApiAuth): void {
  app.get<{ Params: { ws: string; caseId: string; "*": string } }>("/api/ws/:ws/cases/:caseId/frames/*", async (req, reply) => {
    const ws = workspaceOf(auth, req, reply);
    return ws === undefined ? reply : sendEvidence(reply, paths, ws, req.params.caseId, `frames/${req.params["*"]}`);
  });
  app.get<{ Params: { ws: string; caseId: string; "*": string } }>("/api/ws/:ws/cases/:caseId/evidence/*", async (req, reply) => {
    const ws = workspaceOf(auth, req, reply);
    return ws === undefined ? reply : sendEvidence(reply, paths, ws, req.params.caseId, req.params["*"]);
  });
}

/** A static evidence file of one case, or 404 (unknown case id, other file types, anything leaving the folder). */
function sendEvidence(reply: FastifyReply, paths: Paths, ws: string, caseId: string, rel: string): FastifyReply {
  const type = EVIDENCE_TYPES[path.extname(rel)];
  if (!CaseIdSchema.safeParse(caseId).success || type === undefined || rel.split(/[/\\]/).some((s) => s === ".." || s === "")) {
    return reply.code(404).send({ error: "not found" });
  }
  const root = paths.evidence(ws, caseId);
  const file = path.resolve(root, rel);
  if (!file.startsWith(`${root}${path.sep}`) || !existsSync(file)) {
    return reply.code(404).send({ error: "not found" });
  }
  return reply.type(type).header("cache-control", EVIDENCE_CACHE).send(readFileSync(file));
}

/** One SSE frame for a log line: Witness frames go out as their URL only, never image bytes. */
function sseFrame(id: number, line: LogLine): string {
  if (line.event === "witness.frame") {
    return `id: ${id}\nevent: frame\ndata: ${JSON.stringify({ caseId: line.caseId, ts: line.ts, url: line.detail })}\n\n`;
  }
  return `id: ${id}\nevent: ${line.event === "narrate" ? "narrate" : "log"}\ndata: ${JSON.stringify(line)}\n\n`;
}

/**
 * SSE: backlog after `Last-Event-ID` (or `?after=`), then new rows as they are projected, plus a heartbeat. It ends when
 * the caller may no longer read the workspace (signed out, session over, email taken off the list).
 */
function streamEvents(
  req: FastifyRequest<{ Querystring: { after?: string } }>, reply: FastifyReply, db: DatabaseSync, ws: string, stillAllowed: () => boolean,
): void {
  let last = Number(req.headers["last-event-id"] ?? req.query.after ?? 0) || 0;
  reply.hijack();
  reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const flush = (): void => {
    if (!stillAllowed()) {
      reply.raw.end();
      return;
    }
    const rows = eventsAfter(db, ws, last);
    for (const r of rows) {
      reply.raw.write(sseFrame(r.id, r.line));
      last = r.id;
    }
    if (rows.length === MAX_PAGE) {
      // Too far behind: tell the page to reload instead of buffering without bound.
      reply.raw.write("event: reload\ndata: {}\n\n");
    }
  };
  flush();
  const poll = setInterval(flush, SSE_POLL_MS);
  const beat = setInterval(() => reply.raw.write(": heartbeat\n\n"), SSE_HEARTBEAT_MS);
  reply.raw.on("close", () => {
    clearInterval(poll);
    clearInterval(beat);
  });
}

/** The built UI (`ui/dist`) as static files, when it exists. */
function serveUi(app: FastifyInstance): void {
  const dist = path.join(packageRoot(), "ui", "dist");
  const types: Readonly<Record<string, string>> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
  app.get<{ Params: { "*": string } }>("/*", async (req, reply) => {
    if (req.params["*"].startsWith("api/")) {
      return reply.code(404).send({ error: "not found" });
    }
    const rel = req.params["*"] === "" ? "index.html" : req.params["*"];
    const file = path.resolve(dist, rel);
    const target = file.startsWith(`${dist}${path.sep}`) && existsSync(file) ? file : path.join(dist, "index.html");
    if (!existsSync(target)) {
      return reply.code(404).send({ error: "not found" });
    }
    return reply.type(types[path.extname(target)] ?? "application/octet-stream").send(readFileSync(target));
  });
}

export async function startApi(paths: Paths, port: number, auth?: ApiAuth): Promise<FastifyInstance> {
  const app = buildApi(paths, auth);
  try {
    await app.listen({ port, host: "127.0.0.1" });
  } catch (error) {
    await app.close();
    throw error;
  }
  const address = app.server.address();
  const actual = typeof address === "object" && address !== null ? address.port : port;
  hostLog(paths).write({ agent: "api", event: "api.listening", detail: `http://127.0.0.1:${actual}` });
  return app;
}

/**
 * Start the API. While another program holds the port, say so once and keep trying quietly: exiting would only make the
 * supervisor restart this process again and again.
 */
async function startWhenPortIsFree(paths: Paths, port: number, retryMs: number): Promise<FastifyInstance> {
  for (let said = false; ; said = true) {
    try {
      return await startApi(paths, port);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") {
        throw error;
      }
      if (!said) {
        const message = `The API can't start: port ${port} is already in use by another program. Find it with `
          + `"lsof -nP -iTCP:${port} -sTCP:LISTEN" and stop it, or start NightCrawler with --api-port <another port>. `
          + "Cases keep running meanwhile, and the API starts by itself when the port is free.";
        hostLog(paths).write({ agent: "api", event: "api.port_taken", detail: message });
        warn(message);
      }
      await sleep(retryMs);
    }
  }
}

export async function runApi(paths: Paths, port: number, retryMs: number = API_PORT_RETRY_MS): Promise<void> {
  loginWarnings(process.env).forEach(warn);
  const app = await startWhenPortIsFree(paths, port, retryMs);
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      void app.close().then(() => resolve());
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  });
}
