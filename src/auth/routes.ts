import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { LOGIN_BODY_MAX_BYTES } from "../constants.js";
import type { LoginAnswer, LoginService } from "./login.js";

/** The token of an `Authorization: Bearer` header, or "". */
export function bearerToken(req: FastifyRequest): string {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
}

function send(reply: FastifyReply, answer: LoginAnswer): FastifyReply {
  if (answer.retryAfterS !== undefined) {
    void reply.header("retry-after", String(answer.retryAfterS));
  }
  return reply.code(answer.status).header("cache-control", "no-store").send(answer.body);
}

/**
 * Sign-in and sign-out. The client address is the connection's own: a forwarded-for header is anyone's to write, so it
 * is not believed (behind a proxy, everyone shares the proxy's limit).
 */
export function loginRoutes(app: FastifyInstance, login: LoginService): void {
  const options = { bodyLimit: LOGIN_BODY_MAX_BYTES };
  app.post("/api/login/start", options, async (req, reply) => send(reply, login.start(req.body, req.ip)));
  app.post("/api/login/verify", options, async (req, reply) => send(reply, login.verify(req.body, req.ip)));
  app.post("/api/logout", options, async (req, reply) => {
    login.signOut(bearerToken(req));
    return send(reply, { status: 200, body: { ok: true } });
  });
}
