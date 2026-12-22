import { LOGIN_CODE_TTL_MS, MAIL_TIMEOUT_MS } from "../constants.js";

const RESEND_URL = "https://api.resend.com/emails";
const MINUTES = LOGIN_CODE_TTL_MS / 60_000;

/** How a code travels: by email, or printed in the crew's own terminal when mail is not set up (local use). */
export type Delivery = "email" | "terminal";

export interface CodeSender {
  readonly delivery: Delivery;
  /** Its errors name no address, code or key. */
  send(email: string, code: string): Promise<void>;
}

type Env = Readonly<Record<string, string | undefined>>;

const set = (value: string | undefined): string | undefined => (value === undefined || value.trim() === "" ? undefined : value.trim());

/** `ann@x.com` as `a***@x.com`: enough to tell two people at one terminal apart. */
function masked(email: string): string {
  return `${email.slice(0, 1)}***${email.slice(email.lastIndexOf("@"))}`;
}

export function codeSender(env: Env, fetchImpl: typeof fetch, print: (line: string) => void): CodeSender {
  const key = set(env["NC_RESEND_API_KEY"]);
  const from = set(env["NC_MAIL_FROM"]);
  if (key === undefined || from === undefined) {
    return {
      delivery: "terminal",
      send: async (email, code) => print(`Sign-in code for ${masked(email)}: ${code} (works once, for ${MINUTES} minutes)`),
    };
  }
  return { delivery: "email", send: (email, code) => sendMail(fetchImpl, { key, from, email, code }) };
}

async function sendMail(fetchImpl: typeof fetch, m: { key: string; from: string; email: string; code: string }): Promise<void> {
  let status: number;
  try {
    const res = await fetchImpl(RESEND_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${m.key}`, "content-type": "application/json" },
      body: JSON.stringify({
        from: m.from, to: [m.email], subject: "Your NightCrawler sign-in code",
        text: `Your sign-in code is ${m.code}\n\nIt works once, for ${MINUTES} minutes. If you did not ask for it, ignore this email.\n`,
      }),
      signal: AbortSignal.timeout(MAIL_TIMEOUT_MS),
    });
    status = res.status;
  } catch {
    // The cause is left out on purpose: it could quote the request.
    throw new Error("the mail service could not be reached");
  }
  if (status < 200 || status > 299) {
    throw new Error(`the mail service answered HTTP ${status}`);
  }
}
