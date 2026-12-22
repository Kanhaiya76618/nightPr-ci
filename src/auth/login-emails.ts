import { z } from "zod";
import { IdSchema } from "../schemas/config.js";

/** An email address as we compare it: trimmed and lowercased. */
export const LoginEmailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());

const EntrySchema = z.strictObject({ email: LoginEmailSchema, workspaces: z.array(IdSchema).min(1) });

export interface LoginEmails {
  /** Who may sign in, and the workspaces each may read and control. */
  readonly people: ReadonlyMap<string, readonly string[]>;
  /** 1-based positions of entries that are not valid. They sign nobody in, and are never shown: they may hold an address. */
  readonly badEntries: readonly number[];
}

/** `NC_LOGIN_EMAILS`: `a@x.com=ws1,ws2;b@y.com=ws3`. */
export function parseLoginEmails(text: string | undefined): LoginEmails {
  const people = new Map<string, readonly string[]>();
  const badEntries: number[] = [];
  (text ?? "").split(";").forEach((raw, i) => {
    if (raw.trim() === "") {
      return;
    }
    const eq = raw.lastIndexOf("=");
    const entry = EntrySchema.safeParse({
      email: raw.slice(0, Math.max(0, eq)),
      workspaces: raw.slice(eq + 1).split(",").map((w) => w.trim()).filter((w) => w !== ""),
    });
    if (entry.success) {
      people.set(entry.data.email, [...new Set([...(people.get(entry.data.email) ?? []), ...entry.data.workspaces])]);
    } else {
      badEntries.push(i + 1);
    }
  });
  return { people, badEntries };
}
