import { useEffect, useState } from "react";
import { startLogin, verifyLogin, type Delivery } from "../login.js";

/** Wait between two codes for one email. */
const RESEND_AFTER_MS = 30_000;

/** Why the page asks to sign in again: a new object each time, so the same words are shown again. */
export interface SignInFailure {
  readonly message: string;
}

/** The same words for any email: they don't tell who is on the list. */
export function sentNotice(delivery: Delivery): string {
  return delivery === "email"
    ? "If this email is on the crew's list, a code is on its way."
    : "Mail is not set up. If this email is on the crew's list, its code is in the crew's terminal.";
}

/** Whole seconds until `until`, counting down. */
function useSecondsLeft(until: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= until) {
        clearInterval(timer);
      }
    }, 1_000);
    return () => clearInterval(timer);
  }, [until]);
  return Math.max(0, Math.ceil((until - now) / 1_000));
}

type Step = "email" | "code" | "token";

/** The state of the sign-in page: which step is open, what was typed, and the calls to the API. */
export function useSignIn(onSignIn: (token: string) => void, failure: SignInFailure | undefined) {
  const [step, setStep] = useState<Step>("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(failure?.message);
  const [notice, setNotice] = useState("");
  const [resendAt, setResendAt] = useState(0);
  const resendInS = useSecondsLeft(resendAt);
  useEffect(() => setError(failure?.message), [failure]);

  const open = (next: Step): void => {
    setStep(next);
    setError(undefined);
    setNotice("");
    setCode("");
  };
  const send = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    setNotice("");
    const result = await startLogin(email.trim());
    setBusy(false);
    if (result.status === "failed") {
      setError(result.message);
      return;
    }
    open("code");
    setNotice(sentNotice(result.delivery));
    setResendAt(Date.now() + RESEND_AFTER_MS);
  };
  const verify = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    const result = await verifyLogin(email.trim(), code);
    setBusy(false);
    if (result.status === "failed") {
      setError(result.message);
      return;
    }
    onSignIn(result.token);
  };
  const withToken = (token: string): void => {
    setError(undefined);
    onSignIn(token);
  };
  return { step, email, setEmail, code, setCode, busy, error, notice, resendInS, open, send, verify, withToken };
}
