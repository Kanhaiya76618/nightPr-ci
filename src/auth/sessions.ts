import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SESSION_TTL_MS } from "../constants.js";

const SCHEMA = "CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires INTEGER NOT NULL);";
/** 32 random bytes in base64url. */
const TOKEN = /^[\w-]{43}$/;

const hashOf = (token: string): string => createHash("sha256").update(token).digest("hex");

/**
 * Signed-in sessions in `state/sessions.sqlite`, so a crew restart keeps people signed in. A token is stored only as its
 * SHA-256 hash (it is 32 random bytes, so it can't be guessed from it). A session names an email, not workspaces: what
 * the email may see is looked up on every request.
 */
export class Sessions {
  private db: DatabaseSync | undefined;

  constructor(private readonly file: string, private readonly now: () => number) {}

  create(email: string): { readonly token: string; readonly expiresAt: number } {
    const db = this.open();
    const token = randomBytes(32).toString("base64url");
    const expiresAt = this.now() + SESSION_TTL_MS;
    db.prepare("DELETE FROM sessions WHERE expires <= ?").run(this.now());
    db.prepare("INSERT INTO sessions (token_hash, email, expires) VALUES (?, ?, ?)").run(hashOf(token), email, expiresAt);
    return { token, expiresAt };
  }

  emailOf(token: string): string | undefined {
    if (!this.mayExist(token)) {
      return undefined;
    }
    const row = this.open().prepare("SELECT email FROM sessions WHERE token_hash = ? AND expires > ?").get(hashOf(token), this.now()) as { email: string } | undefined;
    return row?.email;
  }

  remove(token: string): void {
    if (this.mayExist(token)) {
      this.open().prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashOf(token));
    }
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }

  /** Reading never creates the file: nobody has signed in yet when it is missing. */
  private mayExist(token: string): boolean {
    return TOKEN.test(token) && (this.db !== undefined || existsSync(this.file));
  }

  private open(): DatabaseSync {
    if (this.db === undefined) {
      mkdirSync(path.dirname(this.file), { recursive: true });
      closeSync(openSync(this.file, "a", 0o600)); // SQLite's side files take the mode of the file they belong to.
      const db = new DatabaseSync(this.file);
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec(SCHEMA);
      this.db = db;
    }
    return this.db;
  }
}
