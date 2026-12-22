import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { LOGIN_CODE_TTL_MS, LOGIN_MAX_TRIES } from "../constants.js";

interface Pending {
  readonly mac: Buffer;
  readonly expires: number;
  readonly tries: number;
}

/**
 * Six-digit sign-in codes, one per email. Only an HMAC is kept, in memory, under a key made at start-up: a restart ends
 * every open code (a person asks for a new one). There is at most one entry per allowed email.
 */
export class LoginCodes {
  private readonly key = randomBytes(32);
  private readonly noCode = randomBytes(32);
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly now: () => number) {}

  /** A new code, replacing any older one. For an email that is not allowed the same work is done and nothing is kept. */
  issue(email: string, allowed: boolean): string {
    const code = String(randomInt(1_000_000)).padStart(6, "0");
    const entry: Pending = { mac: this.mac(email, code), expires: this.now() + LOGIN_CODE_TTL_MS, tries: 0 };
    if (allowed) {
      this.pending.set(email, entry);
    }
    return code;
  }

  /** True once for the right code in time. Every call counts as a try; the last one allowed ends the code. */
  redeem(email: string, code: string): boolean {
    const entry = this.pending.get(email);
    const same = timingSafeEqual(this.mac(email, code), entry?.mac ?? this.noCode);
    if (entry === undefined) {
      return false;
    }
    const alive = entry.expires > this.now();
    const tries = entry.tries + 1;
    if (same || !alive || tries >= LOGIN_MAX_TRIES) {
      this.pending.delete(email);
    } else {
      this.pending.set(email, { ...entry, tries });
    }
    return same && alive;
  }

  private mac(email: string, code: string): Buffer {
    return createHmac("sha256", this.key).update(`${email}\0${code}`).digest();
  }
}
