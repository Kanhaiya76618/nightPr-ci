/** The sign-in calls. Their failures are plain sentences to show as they are; none repeats an email, a code or a token. */
export type Delivery = "email" | "terminal";

export interface Failed {
  readonly status: "failed";
  readonly message: string;
}
export type StartResult = { readonly status: "sent"; readonly delivery: Delivery } | Failed;
export type VerifyResult = { readonly status: "ok"; readonly token: string } | Failed;
type Answer = { readonly status: "answered"; readonly body: Readonly<Record<string, unknown>> } | Failed;

const failed = (message: string): Failed => ({ status: "failed", message });

async function post(path: string, body: object, fetchImpl: typeof fetch): Promise<Answer> {
  let res: Response;
  try {
    res = await fetchImpl(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    return failed("The crew's API did not answer. Check that the crew is running, then try again.");
  }
  const answer = (await res.json().catch(() => ({}))) as Readonly<Record<string, unknown>>;
  if (res.ok) {
    return { status: "answered", body: answer };
  }
  return failed(typeof answer["error"] === "string" ? answer["error"] : `Sign-in did not work: the API answered ${res.status}.`);
}

/** Ask for a code. The answer is the same for any email. */
export async function startLogin(email: string, fetchImpl: typeof fetch = fetch): Promise<StartResult> {
  const r = await post("/api/login/start", { email }, fetchImpl);
  return r.status === "failed" ? r : { status: "sent", delivery: r.body["delivery"] === "terminal" ? "terminal" : "email" };
}

/** Exchange the code for a session token. */
export async function verifyLogin(email: string, code: string, fetchImpl: typeof fetch = fetch): Promise<VerifyResult> {
  const r = await post("/api/login/verify", { email, code }, fetchImpl);
  if (r.status === "failed") {
    return r;
  }
  const token = r.body["token"];
  return typeof token === "string" ? { status: "ok", token } : failed("Sign-in did not work: the API sent no session.");
}

/** End the session on the server. The browser has already forgotten it, so an API that is down does not stop a sign-out. */
export async function logout(token: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  if (token === "") {
    return;
  }
  await fetchImpl("/api/logout", { method: "POST", headers: { authorization: `Bearer ${token}` }, keepalive: true }).catch(() => undefined);
}
