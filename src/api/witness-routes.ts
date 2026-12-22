import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { FAILING_OUTPUT_FILE } from "../constants.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Paths } from "../paths.js";
import { parseWitnessLines, readWitnessRun, witnessFrameUrl, type WitnessRecord } from "../witness/journal.js";

/** How often the live stream looks for new journal lines, and the heartbeat. */
const WITNESS_POLL_MS = 500;
const WITNESS_HEARTBEAT_MS = 15_000;

type CaseParams = { Params: { ws: string; caseId: string } };

/** The case named in the path if the caller's token may read its workspace (the workspace comes from the session); else 404 sent. */
export type CaseOf = (req: FastifyRequest<CaseParams>, reply: FastifyReply) => {
  readonly ws: string;
  readonly caseId: string;
  /** Asked again while a stream is open: a session can end meanwhile. */
  readonly stillAllowed: () => boolean;
} | undefined;

/** The saved Witness run of a case (for replay) and its live stream: frames as URLs, actions as they happen. */
export function witnessRoutes(app: FastifyInstance, paths: Paths, caseOf: CaseOf): void {
  app.get<CaseParams>("/api/ws/:ws/cases/:caseId/witness", async (req, reply) => {
    const c = caseOf(req, reply);
    return c === undefined ? reply : readWitnessRun(paths.witnessJournal(c.ws, c.caseId), c.ws, c.caseId);
  });
  app.get<CaseParams>("/api/ws/:ws/cases/:caseId/witness/live", (req, reply) => {
    const c = caseOf(req, reply);
    if (c !== undefined) {
      streamWitness(reply, paths.witnessJournal(c.ws, c.caseId), c);
    }
  });
}

/** The case's failing test output (the excerpt the Reproducer kept), as plain text. */
export function outputRoute(app: FastifyInstance, paths: Paths, caseOf: CaseOf): void {
  app.get<CaseParams>("/api/ws/:ws/cases/:caseId/output", async (req, reply) => {
    const c = caseOf(req, reply);
    if (c === undefined) {
      return reply;
    }
    const file = path.join(paths.caseDir(c.ws, c.caseId), FAILING_OUTPUT_FILE);
    return existsSync(file) ? reply.type("text/plain; charset=utf-8").send(readFileSync(file, "utf8")) : reply.code(404).send({ error: "not found" });
  });
}

/** One SSE message per record; a frame carries its URL only, never image bytes. */
function sseRecord(r: WitnessRecord, ws: string, caseId: string): string {
  let data: unknown = r;
  if (r.kind === "frame" || r.kind === "drop") {
    data = { ts: r.ts, url: witnessFrameUrl(ws, caseId, r.file), label: r.label, journey: r.journey };
  } else if (r.kind === "run") {
    data = { ts: r.ts, label: r.label, journey: r.journey, viewport: r.viewport };
  }
  return `event: ${r.kind}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** New whole lines of the journal since `offset`, and the offset after them. */
function readNew(file: string, offset: number): { text: string; offset: number } {
  if (!existsSync(file)) {
    return { text: "", offset: 0 };
  }
  const size = statSync(file).size;
  const from = size < offset ? 0 : offset;
  if (size === from) {
    return { text: "", offset: from };
  }
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(size - from);
    readSync(fd, buf, 0, buf.length, from);
    const end = buf.lastIndexOf(0x0a);
    return end < 0 ? { text: "", offset: from } : { text: buf.subarray(0, end + 1).toString("utf8"), offset: from + end + 1 };
  } finally {
    closeSync(fd);
  }
}

/** The whole run so far, then each new record as the runner writes it, plus a heartbeat. */
function streamWitness(reply: FastifyReply, file: string, { ws, caseId, stillAllowed }: NonNullable<ReturnType<CaseOf>>): void {
  let offset = 0;
  reply.hijack();
  reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const flush = (): void => {
    if (!stillAllowed()) {
      reply.raw.end();
      return;
    }
    const next = readNew(file, offset);
    offset = next.offset;
    for (const r of parseWitnessLines(next.text, ws, caseId)) {
      reply.raw.write(sseRecord(r, ws, caseId));
    }
  };
  flush();
  const poll = setInterval(flush, WITNESS_POLL_MS);
  const beat = setInterval(() => reply.raw.write(": heartbeat\n\n"), WITNESS_HEARTBEAT_MS);
  reply.raw.on("close", () => {
    clearInterval(poll);
    clearInterval(beat);
  });
}
