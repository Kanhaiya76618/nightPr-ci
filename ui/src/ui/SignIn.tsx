import { useId, useState } from "react";

/** The sign-in card: the only place the token is typed. The parent keeps it in sessionStorage. */
export function SignIn({ onSignIn, error }: { readonly onSignIn: (token: string) => void; readonly error?: string }) {
  const id = useId();
  const [token, setTokenValue] = useState("");
  return (
    <main className="signin-page">
      <form className="signin" onSubmit={(e) => { e.preventDefault(); onSignIn(token.trim()); }}>
        <h1>Enter your API token</h1>
        <label htmlFor={id}>API token</label>
        <input id={id} type="password" autoComplete="off" required value={token} onChange={(e) => setTokenValue(e.target.value)} />
        {error === undefined ? null : <p className="signin-error" role="alert">{error}</p>}
        <button type="submit" className="btn btn-primary">Sign in</button>
        <p className="signin-hint">Your crew owner sets tokens in <code>NC_API_TOKENS</code> on the API host; it is kept for this tab only.</p>
      </form>
    </main>
  );
}
