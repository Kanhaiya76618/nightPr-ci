import { useContext, useEffect, useId, useRef, useState, type RefObject } from "react";
import { LogoMark } from "../brand/LogoMark.js";
import { GlimFigure } from "../guide/Glim.js";
import { GlimContext } from "../guide/glim-context.js";
import type { Theme } from "../layout.js";
import { useSignIn, type SignInFailure } from "./useSignIn.js";

export type { SignInFailure } from "./useSignIn.js";

const GLIM_PX = 72;
const ERROR_ID = "signin-error";

/** The six digits in what was typed or pasted ("123 456", "Your code: 123456"). */
export function codeDigits(text: string): string {
  return text.replace(/\D/g, "").slice(0, 6);
}

/** Focus the field when its step opens, and again when its value is refused. */
function useFieldFocus(invalid: boolean): RefObject<HTMLInputElement | null> {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), [invalid]);
  return ref;
}

const invalidProps = (invalid: boolean): object => (invalid ? { "aria-invalid": true, "aria-describedby": ERROR_ID } : {});

interface EmailFormProps {
  readonly email: string;
  readonly busy: boolean;
  readonly invalid: boolean;
  readonly onEmail: (email: string) => void;
  readonly onSubmit: () => void;
  readonly onToken: () => void;
}

function EmailForm(p: EmailFormProps) {
  const id = useId();
  const field = useFieldFocus(p.invalid);
  return (
    <form className="signin-form" onSubmit={(e) => { e.preventDefault(); p.onSubmit(); }}>
      <label htmlFor={id}>Email</label>
      <input ref={field} id={id} type="email" autoComplete="email" required value={p.email} onChange={(e) => p.onEmail(e.target.value)} {...invalidProps(p.invalid)} />
      <button type="submit" className="btn btn-primary" disabled={p.busy}>Send code</button>
      <button type="button" className="btn-link" onClick={p.onToken}>Use an API token instead</button>
    </form>
  );
}

export interface CodeFormProps {
  readonly code: string;
  readonly busy: boolean;
  readonly invalid: boolean;
  /** Seconds before a new code can be asked for. */
  readonly resendInS: number;
  readonly onCode: (code: string) => void;
  readonly onSubmit: () => void;
  readonly onResend: () => void;
  readonly onOtherEmail: () => void;
}

export function CodeForm(p: CodeFormProps) {
  const id = useId();
  const field = useFieldFocus(p.invalid);
  return (
    <form className="signin-form" onSubmit={(e) => { e.preventDefault(); p.onSubmit(); }}>
      <label htmlFor={id}>6-digit code</label>
      <input
        ref={field} id={id} className="signin-code" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" title="The 6 digits of the code"
        required value={p.code} onChange={(e) => p.onCode(codeDigits(e.target.value))} {...invalidProps(p.invalid)}
      />
      <button type="submit" className="btn btn-primary" disabled={p.busy}>Sign in</button>
      <div className="signin-more">
        <button type="button" className="btn btn-quiet" disabled={p.busy || p.resendInS > 0} onClick={p.onResend}>{p.resendInS > 0 ? `Send a new code in ${p.resendInS} s` : "Send a new code"}</button>
        <button type="button" className="btn btn-quiet" disabled={p.busy} onClick={p.onOtherEmail}>Use another email</button>
      </div>
    </form>
  );
}

export interface TokenFormProps {
  readonly invalid: boolean;
  readonly onSubmit: (token: string) => void;
  readonly onEmail: () => void;
}

export function TokenForm({ invalid, onSubmit, onEmail }: TokenFormProps) {
  const id = useId();
  const field = useFieldFocus(invalid);
  const [token, setTokenValue] = useState("");
  return (
    <form className="signin-form" onSubmit={(e) => { e.preventDefault(); onSubmit(token.trim()); }}>
      <label htmlFor={id}>API token</label>
      <input ref={field} id={id} type="password" autoComplete="off" required value={token} onChange={(e) => setTokenValue(e.target.value)} {...invalidProps(invalid)} />
      <button type="submit" className="btn btn-primary">Sign in</button>
      <p className="signin-hint">Your crew owner sets tokens in <code>NC_API_TOKENS</code> on the API host; it is kept for this tab only.</p>
      <button type="button" className="btn-link" onClick={onEmail}>Use an email code instead</button>
    </form>
  );
}

export interface SignInProps {
  /** The parent keeps the token in sessionStorage. */
  readonly onSignIn: (token: string) => void;
  readonly theme: Theme;
  readonly onTheme: () => void;
  readonly failure?: SignInFailure;
}

/** The sign-in page: an email, then the code sent to it; or an API token. */
export function SignIn({ onSignIn, theme, onTheme, failure }: SignInProps) {
  const { hidden } = useContext(GlimContext);
  const s = useSignIn(onSignIn, failure);
  const invalid = s.error !== undefined;
  return (
    <main className="signin-page">
      <div className="signin">
        <div className="signin-head">
          <LogoMark size={48} />
          {hidden ? null : <GlimFigure pose="wave" size={GLIM_PX} />}
        </div>
        <h1>Sign in to NightCrawler</h1>
        <p className="signin-hint signin-notice" role="status">{s.notice}</p>
        {s.error === undefined ? null : <p id={ERROR_ID} className="signin-error" role="alert">{s.error}</p>}
        {s.step === "email" ? <EmailForm email={s.email} busy={s.busy} invalid={invalid} onEmail={s.setEmail} onSubmit={() => void s.send()} onToken={() => s.open("token")} /> : null}
        {s.step === "code" ? (
          <CodeForm
            code={s.code} busy={s.busy} invalid={invalid} resendInS={s.resendInS}
            onCode={s.setCode} onSubmit={() => void s.verify()} onResend={() => void s.send()} onOtherEmail={() => s.open("email")}
          />
        ) : null}
        {s.step === "token" ? <TokenForm invalid={invalid} onSubmit={s.withToken} onEmail={() => s.open("email")} /> : null}
        <div className="signin-foot">
          <button type="button" className="btn btn-quiet" onClick={onTheme} aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}>
            <span aria-hidden="true">{theme === "dark" ? "☀" : "☾"}</span> {theme === "dark" ? "Light" : "Dark"}
          </button>
        </div>
      </div>
    </main>
  );
}
