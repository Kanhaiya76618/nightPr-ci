import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApi, envAuth, startApi } from "../src/api/server.js";
import { LoginService } from "../src/auth/login.js";
import { parseLoginEmails } from "../src/auth/login-emails.js";
import { RateLimiter } from "../src/auth/rate-limit.js";
import { LOGIN_CODE_TTL_MS, LOGIN_MAX_TRIES, LOGIN_SENDS_PER_EMAIL, LOGIN_STARTS_PER_ADDRESS, LOGIN_VERIFIES_PER_EMAIL, LOGIN_WINDOW_MS, SESSION_TTL_MS } from "../src/constants.js";
import type { LogLine } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { applyLine, openReadModel } from "../src/store/read-model.js";
import { waitFor } from "./helpers.js";

const ANN = "ann@example.com";
const BEN = "ben@example.com";
const STRANGER = "stranger@example.com";
const MAIL_KEY = "mail-key-for-tests-only";
const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

interface Sent {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: { from: string; to: string[]; subject: string; text: string };
}

function rig(over: { env?: Record<string, string | undefined>; paths?: Paths; mailStatus?: number } = {}) {
  const paths = over.paths ?? new Paths(mkdtempSync(path.join(tmpdir(), "nc-login-")));
  const env: Record<string, string | undefined> = {
    NC_LOGIN_EMAILS: `Ann@Example.com=team-a;${BEN}=team-b`, NC_API_TOKENS: "tok-a=team-a",
    NC_RESEND_API_KEY: MAIL_KEY, NC_MAIL_FROM: "NightCrawler <crew@example.com>", ...over.env,
  };
  const clock = { now: Date.parse("2026-12-22T18:00:00Z") };
  const sent: Sent[] = [];
  const printed: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) as Sent["body"] });
    return Response.json({ id: "m" }, { status: over.mailStatus ?? 200 });
  }) as unknown as typeof fetch;
  const login = new LoginService({ paths, env, fetchImpl, now: () => clock.now, print: (l) => printed.push(l) });
  const app = buildApi(paths, envAuth(env, login));
  apps.push(app);
  const post = (url: string, payload?: object, token?: string, remoteAddress = "10.0.0.1") => app.inject({
    method: "POST", url, remoteAddress, ...(payload === undefined ? {} : { payload }), ...(token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } }),
  });
  const get = (url: string, token: string) => app.inject({ url, headers: { authorization: `Bearer ${token}` } });
  const start = (email: string, address?: string) => post("/api/login/start", { email }, undefined, address);
  const verify = (email: string, code: string, address?: string) => post("/api/login/verify", { email, code }, undefined, address);
  /** Ask for a code and read it from the mail that was sent. */
  const codeFor = async (email: string): Promise<string> => {
    const before = sent.length;
    expect((await start(email)).statusCode).toBe(200);
    await waitFor(() => sent.length > before);
    return /\b\d{6}\b/.exec(sent.at(-1)?.body.text ?? "")?.[0] ?? "";
  };
  const signIn = async (email: string): Promise<string> => ((await verify(email, await codeFor(email))).json() as { token: string }).token;
  return { paths, env, clock, sent, printed, app, post, get, start, verify, codeFor, signIn };
}

const wrong = (code: string): string => (code === "000000" ? "000001" : "000000");
const later = (): Promise<void> => new Promise((r) => setTimeout(r, 30));

function line(ws: string, caseId: string): LogLine {
  return {
    ts: "2026-12-22T18:00:00.000Z", ws, night: "2026-12-22", caseId, agent: "x", stage: null, step: null,
    event: "case.enqueued", detail: "A case", costUsd: 0, idempotentSkip: false, resumed: false,
  };
}

function seed(paths: Paths): void {
  const db = openReadModel(paths);
  applyLine(db, line("team-a", "aaaaaaaaaaaa"));
  applyLine(db, line("team-b", "bbbbbbbbbbbb"));
  db.close();
}

function filesUnder(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: "utf8" }).map((f) => path.join(dir, f)).filter((f) => statSync(f).isFile()) : [];
}

describe("NC_LOGIN_EMAILS", () => {
  it("reads emails lowercased with their workspaces, and leaves out what is not valid, by position only", () => {
    const parsed = parseLoginEmails(" Ann@Example.com = team-a, team-b ;not-an-email=team-a;ben@example.com=../x;ben@example.com=;cat@example.com=team-c; ");
    expect([...parsed.people]).toEqual([[ANN, ["team-a", "team-b"]], ["cat@example.com", ["team-c"]]]);
    expect(parsed.badEntries).toEqual([2, 3, 4]);
    expect(parseLoginEmails(undefined).people.size).toBe(0);
  });
});

describe("asking for a code", () => {
  it("gives an allowed and an unknown email the same answer, and mails only the allowed one", async () => {
    const r = rig();
    const [known, unknown] = [await r.start("ANN@example.com"), await r.start(STRANGER)];
    expect(unknown.statusCode).toBe(known.statusCode);
    expect(unknown.body).toBe(known.body);
    const comparable = (h: Record<string, unknown>) => ({ ...h, date: "" });
    expect(comparable(unknown.headers)).toEqual(comparable(known.headers));
    expect(known.json()).toEqual({ ok: true, delivery: "email" });
    expect(known.headers["cache-control"]).toBe("no-store");
    await waitFor(() => r.sent.length > 0);
    await later();
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toMatchObject({ url: "https://api.resend.com/emails", headers: { authorization: `Bearer ${MAIL_KEY}` }, body: { from: "NightCrawler <crew@example.com>", to: [ANN] } });
  });

  it("answers before the mail is sent, and the same when the mail service fails", async () => {
    const r = rig({ mailStatus: 500 });
    const res = await r.start(ANN);
    expect(res.json()).toEqual({ ok: true, delivery: "email" });
    await waitFor(() => filesUnder(path.join(r.paths.root, "runs")).some((f) => readFileSync(f, "utf8").includes("login.mail_failed")));
  });

  it("prints the code in the crew's own terminal when mail is not set up, for an allowed email only", async () => {
    for (const env of [{ NC_RESEND_API_KEY: undefined, NC_MAIL_FROM: undefined }, { NC_MAIL_FROM: "" }]) {
      const r = rig({ env });
      expect((await r.start(ANN)).json()).toEqual({ ok: true, delivery: "terminal" });
      expect((await r.start(STRANGER)).json()).toEqual({ ok: true, delivery: "terminal" });
      await waitFor(() => r.printed.length > 0);
      await later();
      expect(r.printed).toHaveLength(1);
      expect(r.printed[0]).not.toContain(ANN);
      expect(r.sent).toEqual([]);
      expect((await r.verify(ANN, /\b\d{6}\b/.exec(r.printed[0] ?? "")?.[0] ?? "")).statusCode).toBe(200);
    }
  });

  it("refuses what is not an email, or carries anything else, without repeating it", async () => {
    const r = rig();
    for (const body of [{ email: "secret-thing" }, { email: ANN, workspaces: ["team-b"] }, {}]) {
      const res = await r.post("/api/login/start", body);
      expect(res.statusCode).toBe(400);
      expect(res.body).not.toContain("secret-thing");
    }
  });
});

describe("a code", () => {
  it("signs in once: a 32-byte token for 12 hours, and the same code never again", async () => {
    const r = rig();
    const code = await r.codeFor(ANN);
    const res = await r.verify("Ann@example.com", code);
    expect(res.statusCode).toBe(200);
    const { token, expiresAt } = res.json() as { token: string; expiresAt: string };
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    expect(Date.parse(expiresAt)).toBe(r.clock.now + SESSION_TTL_MS);
    expect((await r.get("/api/workspaces", token)).json()).toEqual({ workspaces: ["team-a"] });
    expect((await r.verify(ANN, code)).statusCode).toBe(401);
    r.clock.now += SESSION_TTL_MS;
    expect((await r.get("/api/workspaces", token)).json()).toEqual({ workspaces: [] });
  });

  it("fails when wrong, for another email, expired, or replaced by a new one, always with the same answer", async () => {
    const r = rig();
    const code = await r.codeFor(ANN);
    const bodies = [await r.verify(ANN, wrong(code)), await r.verify(BEN, code), await r.verify(STRANGER, code)];
    r.clock.now += LOGIN_CODE_TTL_MS;
    bodies.push(await r.verify(ANN, code));
    const old = await r.codeFor(ANN);
    let fresh = await r.codeFor(ANN);
    if (fresh === old) {
      fresh = await r.codeFor(ANN);
    }
    bodies.push(await r.verify(ANN, old));
    expect(bodies.map((b) => b.statusCode)).toEqual([401, 401, 401, 401, 401]);
    expect(new Set(bodies.map((b) => b.body)).size).toBe(1);
    expect((await r.verify(ANN, fresh)).statusCode).toBe(200);
  });

  it("allows five tries: the fifth may be right, the sixth never is", async () => {
    const r = rig();
    const first = await r.codeFor(ANN);
    for (let i = 1; i < LOGIN_MAX_TRIES; i++) {
      expect((await r.verify(ANN, wrong(first))).statusCode).toBe(401);
    }
    expect((await r.verify(ANN, first)).statusCode).toBe(200);
    const second = await r.codeFor(BEN);
    for (let i = 0; i < LOGIN_MAX_TRIES; i++) {
      expect((await r.verify(BEN, wrong(second))).statusCode).toBe(401);
    }
    expect((await r.verify(BEN, second)).statusCode).toBe(401);
  });

  it("does not sign in an email taken off the list after the code was sent", async () => {
    const r = rig();
    const code = await r.codeFor(ANN);
    r.env["NC_LOGIN_EMAILS"] = `${BEN}=team-b`;
    expect((await r.verify(ANN, code)).statusCode).toBe(401);
  });
});

describe("rate limits", () => {
  it("limits codes per email, whether or not it is allowed, from any address, until the window ends", async () => {
    for (const email of [ANN, STRANGER]) {
      const r = rig();
      for (let i = 0; i < LOGIN_SENDS_PER_EMAIL; i++) {
        expect((await r.start(email, `10.0.1.${i}`)).statusCode).toBe(200);
      }
      const res = await r.start(email, "10.0.1.99");
      expect(res.statusCode).toBe(429);
      expect(Number(res.headers["retry-after"])).toBe(LOGIN_WINDOW_MS / 1_000);
      expect(res.body).not.toContain(email);
      r.clock.now += LOGIN_WINDOW_MS;
      expect((await r.start(email)).statusCode).toBe(200);
    }
  });

  it("limits tries per email across codes", async () => {
    const r = rig();
    for (let i = 0; i < LOGIN_VERIFIES_PER_EMAIL; i++) {
      expect((await r.verify(ANN, "000000", `10.0.2.${i}`)).statusCode).toBe(401);
    }
    expect((await r.verify(ANN, "000000", "10.0.2.99")).statusCode).toBe(429);
    expect((await r.verify(BEN, "000000")).statusCode).toBe(401);
  });

  it("limits each client address across emails, and does not believe a forwarded address", async () => {
    const r = rig();
    for (let i = 0; i < LOGIN_STARTS_PER_ADDRESS; i++) {
      expect((await r.start(`p${i}@example.com`)).statusCode).toBe(200);
    }
    const spoofed = await r.app.inject({ method: "POST", url: "/api/login/start", remoteAddress: "10.0.0.1", headers: { "x-forwarded-for": "1.2.3.4" }, payload: { email: ANN } });
    expect(spoofed.statusCode).toBe(429);
    expect((await r.start(ANN, "10.0.0.2")).statusCode).toBe(200);
  });

  it("keeps a bounded number of entries, refuses new ones while full, and frees them when their window ends", () => {
    let now = 0;
    const limiter = new RateLimiter({ windowMs: 1_000, maxEntries: 3, now: () => now });
    for (let i = 0; i < 100; i++) {
      limiter.hit(`k${i}`, 1);
    }
    expect(limiter.size).toBe(3);
    expect(limiter.hit("k0", 1)).toBeGreaterThan(0);
    expect(limiter.hit("new", 1)).toBeGreaterThan(0);
    now = 1_000;
    expect(limiter.hit("new", 1)).toBe(0);
    expect(limiter.size).toBe(1);
  });
});

describe("what a session may do", () => {
  it("reads and controls its own workspaces only", async () => {
    const r = rig();
    seed(r.paths);
    const token = await r.signIn(ANN);
    expect((await r.get("/api/ws/team-a/cases", token)).statusCode).toBe(200);
    for (const url of ["/api/ws/team-b/cases", "/api/ws/team-b/cases/bbbbbbbbbbbb", "/api/ws/team-a/cases/bbbbbbbbbbbb", "/api/ws/team-b/events"]) {
      expect((await r.get(url, token)).statusCode).toBe(404);
    }
    expect((await r.post("/api/ws/team-b/stop", undefined, token)).statusCode).toBe(404);
    expect((await r.post("/api/ws/team-b/cases/bbbbbbbbbbbb/restart", { stage: "reproduce" }, token)).statusCode).toBe(404);
    expect(existsSync(r.paths.stopFile)).toBe(false);
    expect((await r.post("/api/ws/team-a/stop", undefined, token)).statusCode).toBe(202);
  });

  it("ends when the email is removed, and follows a change of its workspaces, on the next request", async () => {
    const r = rig();
    const token = await r.signIn(ANN);
    r.env["NC_LOGIN_EMAILS"] = `${ANN}=team-c`;
    expect((await r.get("/api/workspaces", token)).json()).toEqual({ workspaces: ["team-c"] });
    r.env["NC_LOGIN_EMAILS"] = `${BEN}=team-b`;
    expect((await r.get("/api/workspaces", token)).json()).toEqual({ workspaces: [] });
    expect((await r.post("/api/ws/team-a/stop", undefined, token)).statusCode).toBe(404);
  });

  it("ends an open live stream too", async () => {
    const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-login-sse-")));
    seed(paths);
    const env: Record<string, string | undefined> = { NC_LOGIN_EMAILS: `${ANN}=team-a` };
    const printed: string[] = [];
    const app = await startApi(paths, 0, envAuth(env, new LoginService({ paths, env, print: (l) => printed.push(l) })));
    apps.push(app);
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    await app.inject({ method: "POST", url: "/api/login/start", payload: { email: ANN } });
    await waitFor(() => printed.length > 0);
    const code = /\b\d{6}\b/.exec(printed[0] ?? "")?.[0];
    const { token } = (await app.inject({ method: "POST", url: "/api/login/verify", payload: { email: ANN, code } })).json() as { token: string };
    const res = await fetch(`${base}/api/ws/team-a/events`, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    await app.inject({ method: "POST", url: "/api/logout", headers: { authorization: `Bearer ${token}` } });
    expect(await res.text()).toContain("id: 1"); // text() only returns once the server ends the stream
  });

  it("ends at logout, for that session only", async () => {
    const r = rig();
    const [one, two] = [await r.signIn(ANN), await r.signIn(ANN)];
    expect((await r.post("/api/logout", undefined, one)).json()).toEqual({ ok: true });
    expect((await r.get("/api/workspaces", one)).json()).toEqual({ workspaces: [] });
    expect((await r.get("/api/workspaces", two)).json()).toEqual({ workspaces: ["team-a"] });
    expect((await r.post("/api/logout", undefined, "nope")).statusCode).toBe(200);
  });

  it("survives a restart, from a file only its owner can read that holds no token", async () => {
    const r = rig();
    const token = await r.signIn(ANN);
    await r.app.close();
    const again = rig({ paths: r.paths });
    expect((await again.get("/api/workspaces", token)).json()).toEqual({ workspaces: ["team-a"] });
    expect(statSync(r.paths.sessions).mode & 0o777).toBe(0o600);
    for (const file of filesUnder(r.paths.state)) {
      const bytes = readFileSync(file);
      expect(bytes.includes(token)).toBe(false);
      expect(bytes.includes(Buffer.from(token, "base64url"))).toBe(false);
    }
  });

  it("leaves NC_API_TOKENS working", async () => {
    const r = rig();
    expect((await r.get("/api/workspaces", "tok-a")).json()).toEqual({ workspaces: ["team-a"] });
    expect((await r.post("/api/logout", undefined, "tok-a")).statusCode).toBe(200);
    expect((await r.get("/api/workspaces", "tok-a")).json()).toEqual({ workspaces: ["team-a"] });
  });
});

describe("the night log", () => {
  it("never holds a code, a token, an email address or the mail key", async () => {
    const secrets: string[] = [ANN, BEN, STRANGER, MAIL_KEY];
    const logs: string[] = [];
    for (const mailStatus of [200, 500]) {
      const r = rig({ mailStatus });
      const code = await r.codeFor(ANN);
      await r.verify(ANN, wrong(code));
      const token = ((await r.verify(ANN, code)).json() as { token: string }).token;
      await r.start(STRANGER);
      await r.post("/api/logout", undefined, token);
      await later();
      secrets.push(code, token);
      logs.push(...filesUnder(path.join(r.paths.root, "runs")).map((f) => readFileSync(f, "utf8")));
    }
    const text = logs.join("\n");
    expect(text).toContain("login.signed_in");
    expect(text).toContain("login.mail_failed");
    // Timestamps hold digits, so codes are looked for in the text of each line only.
    const details = text.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as LogLine).map((l) => `${l.event} ${l.detail}`).join("\n");
    for (const secret of secrets) {
      expect(details.toLowerCase()).not.toContain(secret.toLowerCase());
    }
  });
});
