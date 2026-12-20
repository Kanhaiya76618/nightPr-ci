import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearToken, getToken, setToken } from "../src/token.js";
import { SignIn } from "../src/ui/SignIn.js";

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

const render = (props: { error?: string } = {}): string => renderToStaticMarkup(createElement(SignIn, { onSignIn: () => undefined, ...props }));

describe("sign-in card", () => {
  it("is a centred card titled 'Enter your API token' with a password field and a primary button", () => {
    const html = render();
    expect(html).toContain('class="signin"');
    expect(html).toMatch(/<h1[^>]*>Enter your API token<\/h1>/);
    expect(html).toMatch(/<input[^>]*type="password"/);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*class="btn btn-primary"[^>]*>Sign in<\/button>/);
  });

  it("labels the field and says in one line where the token comes from", () => {
    const html = render();
    const id = /<input[^>]*id="([^"]+)"/.exec(html)?.[1];
    expect(id).toBeDefined();
    expect(html).toContain(`for="${id ?? ""}"`);
    expect(html).toMatch(/<p class="signin-hint">[^<]*<code>NC_API_TOKENS<\/code>[^<]*<\/p>/);
  });

  it("shows a refused token as an alert, and nothing when there is no error", () => {
    expect(render()).not.toContain('role="alert"');
    expect(render({ error: "That token was refused." })).toMatch(/role="alert"[^>]*>That token was refused\.</);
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
