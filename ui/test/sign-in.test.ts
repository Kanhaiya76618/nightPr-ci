import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GlimContext } from "../src/guide/glim-context.js";
import { logout, startLogin, verifyLogin } from "../src/login.js";
import { clearToken, getToken, setToken } from "../src/token.js";
import { CodeForm, codeDigits, SignIn, TokenForm } from "../src/ui/SignIn.js";
import { sentNotice } from "../src/ui/useSignIn.js";

class MemoryStorage {
  private readonly items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

const g = globalThis as unknown as { sessionStorage?: MemoryStorage; localStorage?: MemoryStorage };

beforeEach(() => {
  g.sessionStorage = new MemoryStorage();
  g.localStorage = new MemoryStorage();
});

afterEach(() => {
  delete g.sessionStorage;
  delete g.localStorage;
});

const nothing = (): undefined => undefined;
const render = (failure?: string, hidden = false): string => renderToStaticMarkup(createElement(GlimContext.Provider, { value: { hidden } },
  createElement(SignIn, { onSignIn: nothing, theme: "dark", onTheme: nothing, ...(failure === undefined ? {} : { failure: { message: failure } }) })));
const code = (over: Partial<ComponentProps<typeof CodeForm>> = {}): string => renderToStaticMarkup(createElement(CodeForm, {
  code: "", busy: false, invalid: false, resendInS: 0, onCode: nothing, onSubmit: nothing, onResend: nothing, onOtherEmail: nothing, ...over,
}));

/** Every input has a label of its own. */
function expectLabelled(html: string): void {
  const id = /<input[^>]*id="([^"]+)"/.exec(html)?.[1];
  expect(id).toBeDefined();
  expect(html).toContain(`for="${id ?? ""}"`);
}

describe("sign-in, step 1", () => {
  it("asks for an email, with our logo and Glim, and offers the API token as a small alternative", () => {
    const html = render();
    expect(html).toMatch(/<h1[^>]*>Sign in to NightCrawler<\/h1>/);
    expect(html).toMatch(/<input[^>]*type="email"[^>]*autoComplete="email"/i);
    expectLabelled(html);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*class="btn btn-primary"[^>]*>Send code<\/button>/);
    expect(html).toMatch(/<button type="button" class="btn-link">Use an API token instead<\/button>/);
    expect(html).toContain('class="logo-mark');
    expect(html).toContain("glim-svg");
    expect(html).toContain("Switch to light mode");
  });

  it("hides Glim when the person hid Glim, and shows a failure as an alert only when there is one", () => {
    expect(render(undefined, true)).not.toContain("glim-svg");
    expect(render()).not.toContain('role="alert"');
    expect(render("That sign-in has ended.")).toMatch(/role="alert"[^>]*>That sign-in has ended\.</);
  });
});

describe("sign-in, step 2", () => {
  it("has a six-digit field a phone can fill in, and the three actions", () => {
    const html = code();
    expect(html).toMatch(/<input[^>]*inputMode="numeric"/i);
    expect(html).toMatch(/<input[^>]*autoComplete="one-time-code"/i);
    expectLabelled(html);
    expect(html).toMatch(/type="submit"[^>]*>Sign in</);
    expect(html).toContain(">Send a new code</button>");
    expect(html).toContain(">Use another email</button>");
  });

  it("says where the code is without telling whether the email is on the list", () => {
    expect(sentNotice("email")).toBe("If this email is on the crew's list, a code is on its way.");
    expect(sentNotice("terminal")).toMatch(/If this email is on the crew's list, .*crew's terminal/);
  });

  it("counts down before a new code can be asked for", () => {
    expect(code({ resendInS: 12 })).toMatch(/<button[^>]*disabled=""[^>]*>Send a new code in 12 s<\/button>/);
  });

  it("keeps the digits of a pasted code", () => {
    expect(codeDigits(" 123 456 ")).toBe("123456");
    expect(codeDigits("Your code: 1234567")).toBe("123456");
  });
});

describe("the API token form", () => {
  it("is the old card: a labelled password field, where the token comes from, and a way back", () => {
    const html = renderToStaticMarkup(createElement(TokenForm, { invalid: false, onSubmit: nothing, onEmail: nothing }));
    expect(html).toMatch(/<input[^>]*type="password"/);
    expectLabelled(html);
    expect(html).toMatch(/<p class="signin-hint">[^<]*<code>NC_API_TOKENS<\/code>[^<]*<\/p>/);
    expect(html).toContain("Use an email code instead");
  });
});

describe("login calls", () => {
  const answering = (body: unknown, status = 200) => vi.fn(async () => Response.json(body, { status }));

  it("ask for a code and say how it travels", async () => {
    const f = answering({ ok: true, delivery: "terminal" });
    expect(await startLogin("a@example.com", f)).toEqual({ status: "sent", delivery: "terminal" });
    expect(f).toHaveBeenCalledWith("/api/login/start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@example.com" }) });
  });

  it("exchange the code for a session, or repeat the API's plain reason", async () => {
    expect(await verifyLogin("a@example.com", "123456", answering({ token: "t", expiresAt: "x" }))).toEqual({ status: "ok", token: "t" });
    expect(await verifyLogin("a@example.com", "123456", answering({ error: "That code is wrong." }, 401))).toEqual({ status: "failed", message: "That code is wrong." });
    const down = vi.fn(async () => { throw new TypeError("fetch failed"); });
    expect(await startLogin("a@example.com", down)).toMatchObject({ status: "failed", message: expect.stringContaining("did not answer") });
  });

  it("sign out on the server with the session, and never fail the sign-out in the browser", async () => {
    const f = answering({ ok: true });
    await logout("tok", f);
    expect(f).toHaveBeenCalledWith("/api/logout", { method: "POST", headers: { authorization: "Bearer tok" }, keepalive: true });
    await expect(logout("tok", vi.fn(async () => { throw new TypeError("offline"); }))).resolves.toBeUndefined();
    const none = answering({});
    await logout("", none);
    expect(none).not.toHaveBeenCalled();
  });
});

describe("token storage", () => {
  it("remembers the token in sessionStorage only, and forgets it on sign-out", () => {
    setToken("s3cret");
    expect(getToken()).toBe("s3cret");
    expect(g.sessionStorage?.getItem("nc-token")).toBe("s3cret");
    expect(g.localStorage?.getItem("nc-token")).toBeNull();
    clearToken();
    expect(getToken()).toBe("");
  });

  it("returns no token without browser storage", () => {
    delete g.sessionStorage;
    expect(getToken()).toBe("");
  });
});
