import { z } from "zod";
import { errorText, say } from "../cli/output.js";
import {
  LOGIN_LIMITER_ENTRIES, LOGIN_SENDS_PER_EMAIL, LOGIN_STARTS_PER_ADDRESS, LOGIN_VERIFIES_PER_ADDRESS, LOGIN_VERIFIES_PER_EMAIL, LOGIN_WINDOW_MS,
} from "../constants.js";
import { hostLog } from "../log/night-log.js";
import type { Paths } from "../paths.js";
import { LoginCodes } from "./codes.js";
import { LoginEmailSchema, parseLoginEmails } from "./login-emails.js";
import { codeSender } from "./mail.js";
import { RateLimiter } from "./rate-limit.js";
import { Sessions } from "./sessions.js";

export interface LoginDeps {
  readonly paths: Paths;
  /** Read on every request, so an email that is taken off the list loses its access. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  /** The crew's own terminal. */
  readonly print?: (line: string) => void;
}

export interface LoginAnswer {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
  readonly retryAfterS?: number;
}

const StartSchema = z.strictObject({ email: LoginEmailSchema });
const VerifySchema = z.strictObject({ email: LoginEmailSchema, code: z.string().regex(/^\d{6}$/) });

/** One answer for a wrong, expired, used or unknown code, and for an email that is not on the list. */
const REFUSED: LoginAnswer = { status: 401, body: { error: "That code is wrong or no longer works. Check it, or send a new one." } };

function tooMany(waitMs: number): LoginAnswer {
  const minutes = Math.ceil(waitMs / 60_000);
  return { status: 429, body: { error: `Too many tries. Wait ${minutes} minute${minutes === 1 ? "" : "s"}, then try again.` }, retryAfterS: Math.ceil(waitMs / 1_000) };
}

/**
 * Sign-in with an email code. `NC_LOGIN_EMAILS` says who may sign in and what they may see. No answer, log line or
 * error tells whether an email is on that list, or repeats an address, a code or a token.
 */
export class LoginService {
  private readonly now: () => number;
  private readonly codes: LoginCodes;
  private readonly sessions: Sessions;
  private readonly limiter: RateLimiter;

  constructor(private readonly deps: LoginDeps) {
    this.now = deps.now ?? Date.now;
    this.codes = new LoginCodes(this.now);
    this.sessions = new Sessions(deps.paths.sessions, this.now);
    this.limiter = new RateLimiter({ windowMs: LOGIN_WINDOW_MS, maxEntries: LOGIN_LIMITER_ENTRIES, now: this.now });
  }

  /** Ask for a code. The code is sent after the answer, so the answer takes as long for any email. */
  start(body: unknown, address: string): LoginAnswer {
    const wait = this.limiter.hit(`start/address/${address}`, LOGIN_STARTS_PER_ADDRESS);
    if (wait > 0) {
      return tooMany(wait);
    }
    const parsed = StartSchema.safeParse(body);
    if (!parsed.success) {
      return { status: 400, body: { error: "Enter an email address." } };
    }
    const { email } = parsed.data;
    const emailWait = this.limiter.hit(`start/email/${email}`, LOGIN_SENDS_PER_EMAIL);
    if (emailWait > 0) {
      return tooMany(emailWait);
    }
    const allowed = this.people().has(email);
    const code = this.codes.issue(email, allowed);
    const sender = codeSender(this.deps.env, this.deps.fetchImpl ?? fetch, this.deps.print ?? say);
    setImmediate(() => {
      if (allowed) {
        sender.send(email, code).then(
          () => this.log("login.code_sent", sender.delivery === "email" ? "a sign-in code was mailed" : "a sign-in code was printed in the terminal"),
          (error: unknown) => this.log("login.mail_failed", `a sign-in code could not be mailed: ${errorText(error)}`),
        );
      }
    });
    return { status: 200, body: { ok: true, delivery: sender.delivery } };
  }

  /** Exchange a code for a session token. */
  verify(body: unknown, address: string): LoginAnswer {
    const wait = this.limiter.hit(`verify/address/${address}`, LOGIN_VERIFIES_PER_ADDRESS);
    if (wait > 0) {
      return tooMany(wait);
    }
    const parsed = VerifySchema.safeParse(body);
    if (!parsed.success) {
      return { status: 400, body: { error: "Enter the 6 digits of the code." } };
    }
    const { email, code } = parsed.data;
    const emailWait = this.limiter.hit(`verify/email/${email}`, LOGIN_VERIFIES_PER_EMAIL);
    if (emailWait > 0) {
      return tooMany(emailWait);
    }
    const right = this.codes.redeem(email, code);
    const workspaces = this.people().get(email);
    if (!right || workspaces === undefined) {
      return REFUSED;
    }
    const { token, expiresAt } = this.sessions.create(email);
    this.log("login.signed_in", `signed in by email code to ${workspaces.join(", ")}`);
    return { status: 200, body: { token, expiresAt: new Date(expiresAt).toISOString() } };
  }

  /** What a session token may read and control now: its email's workspaces, if the email is still on the list. */
  workspacesOf(token: string): readonly string[] {
    const email = this.sessions.emailOf(token);
    return email === undefined ? [] : this.people().get(email) ?? [];
  }

  signOut(token: string): void {
    this.sessions.remove(token);
  }

  close(): void {
    this.sessions.close();
  }

  private people(): ReadonlyMap<string, readonly string[]> {
    return parseLoginEmails(this.deps.env["NC_LOGIN_EMAILS"]).people;
  }

  private log(event: string, detail: string): void {
    hostLog(this.deps.paths).write({ agent: "api", event, detail });
  }
}

/** Settings that would quietly not work, in plain words that quote no value. */
export function loginWarnings(env: Readonly<Record<string, string | undefined>>): string[] {
  const { badEntries } = parseLoginEmails(env["NC_LOGIN_EMAILS"]);
  const [key, from] = [env["NC_RESEND_API_KEY"] ?? "", env["NC_MAIL_FROM"] ?? ""].map((v) => v.trim() !== "");
  return [
    ...(badEntries.length === 0 ? [] : [`NC_LOGIN_EMAILS: entry ${badEntries.join(", ")} is not "email=workspace,workspace", so it signs nobody in`]),
    ...(key === from ? [] : [`${key === true ? "NC_MAIL_FROM" : "NC_RESEND_API_KEY"} is not set, so sign-in codes are printed here instead of mailed`]),
  ];
}
