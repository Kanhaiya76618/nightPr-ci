/** The session token of an email sign-in (or an API token), kept for this browser tab only (sessionStorage), never in the URL or localStorage. */
const TOKEN_KEY = "nc-token";

function store(): Storage | undefined {
  return typeof sessionStorage === "undefined" ? undefined : sessionStorage;
}

export function getToken(): string {
  return store()?.getItem(TOKEN_KEY) ?? "";
}

export function setToken(token: string): void {
  store()?.setItem(TOKEN_KEY, token);
}

export function clearToken(): void {
  store()?.removeItem(TOKEN_KEY);
}
