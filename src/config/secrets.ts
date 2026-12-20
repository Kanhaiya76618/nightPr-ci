import { existsSync, readFileSync } from "node:fs";
import type { Config } from "../schemas/config.js";

/**
 * Secrets: `nightcrawler.yml` names environment variables, never values. Values come from the process
 * environment, or from a dotenv-style `.env` read once at start-up by this small parser (no dependency).
 * Every message names a variable, never its value.
 */
export interface DotenvResult {
  readonly values: Record<string, string>;
  /** 1-based numbers of lines that couldn't be read (never their content: it may be a secret). */
  readonly badLines: readonly number[];
}

const isKeyStart = (c: string): boolean => (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || c === "_";
const isKeyChar = (c: string): boolean => isKeyStart(c) || (c >= "0" && c <= "9");

function validKey(key: string): boolean {
  return key.length > 0 && isKeyStart(key.charAt(0)) && [...key].every(isKeyChar);
}

const ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", "\\": "\\", "\"": "\"" };

/** The value of a double-quoted string starting at index 0, or undefined when it never closes. Linear scan. */
function doubleQuoted(raw: string): string | undefined {
  let out = "";
  for (let i = 1; i < raw.length; i++) {
    const c = raw.charAt(i);
    if (c === "\"") {
      return out;
    }
    if (c === "\\" && i + 1 < raw.length) {
      const next = raw.charAt(i + 1);
      out += ESCAPES[next] ?? `\\${next}`;
      i += 1;
    } else {
      out += c;
    }
  }
  return undefined;
}

function parseValue(raw: string): string | undefined {
  if (raw.startsWith("\"")) {
    return doubleQuoted(raw);
  }
  if (raw.startsWith("'")) {
    const end = raw.indexOf("'", 1);
    return end < 0 ? undefined : raw.slice(1, end);
  }
  const comment = raw.indexOf(" #");
  return (comment < 0 ? raw : raw.slice(0, comment)).trim();
}

export function parseDotenv(text: string): DotenvResult {
  const values: Record<string, string> = {};
  const badLines: number[] = [];
  text.split("\n").forEach((rawLine, index) => {
    let line = rawLine.trim();
    if (line === "" || line.startsWith("#")) {
      return;
    }
    if (line.startsWith("export ")) {
      line = line.slice("export ".length).trimStart();
    }
    const eq = line.indexOf("=");
    const key = eq <= 0 ? "" : line.slice(0, eq).trim();
    const value = validKey(key) ? parseValue(line.slice(eq + 1).trim()) : undefined;
    if (value === undefined) {
      badLines.push(index + 1);
    } else {
      values[key] = value;
    }
  });
  return { values, badLines };
}

/** Read `.env` once; variables already set in the environment win. Returns the names it set. */
export function loadDotenv(file: string, env: Record<string, string | undefined> = process.env): { loaded: string[]; badLines: readonly number[] } {
  if (!existsSync(file)) {
    return { loaded: [], badLines: [] };
  }
  const parsed = parseDotenv(readFileSync(file, "utf8"));
  const loaded: string[] = [];
  for (const [key, value] of Object.entries(parsed.values)) {
    if (env[key] === undefined) {
      env[key] = value;
      loaded.push(key);
    }
  }
  return { loaded, badLines: parsed.badLines };
}

export interface SecretRef {
  readonly workspaceId: string;
  /** The config key (`githubToken`, `modelKey`, `discordWebhook`, ...). */
  readonly key: string;
  /** The environment variable name. */
  readonly name: string;
}

/** Every environment variable `nightcrawler.yml` names, with the workspace and key that name it. */
export function requiredSecrets(config: Config): SecretRef[] {
  return config.workspaces.flatMap((ws) => {
    const named = Object.entries(ws.secrets).map(([key, name]) => ({ workspaceId: ws.id, key, name }));
    const webhook = ws.deliver?.discordWebhook;
    const discord = webhook !== undefined && (ws.deliver?.report ?? []).includes("discord") ? [{ workspaceId: ws.id, key: "discordWebhook", name: webhook }] : [];
    return [...named, ...discord];
  });
}

type Env = Readonly<Record<string, string | undefined>>;

/** Plain problems: missing variables, and classic GitHub tokens (threat model T12). Never a value. */
export function checkSecrets(config: Config, env: Env = process.env): string[] {
  return requiredSecrets(config).flatMap((s) => {
    const value = env[s.name];
    if (value === undefined || value.trim() === "") {
      return [`missing environment variable ${s.name} (workspace ${s.workspaceId}, secret ${s.key}); set it in .env or the environment`];
    }
    if (s.key === "githubToken" && value.startsWith("ghp_")) {
      return [`${s.name} (workspace ${s.workspaceId}) holds a classic GitHub token; use a fine-grained token limited to the target repo`];
    }
    return [];
  });
}

/** Fail fast before anything starts. */
export function assertSecrets(config: Config, env: Env = process.env): void {
  const problems = checkSecrets(config, env);
  if (problems.length > 0) {
    throw new Error(`nightcrawler start --live needs ${problems.length} secret(s):\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
}

/** The secret values, so the log writer can scrub them. */
export function secretValues(config: Config, env: Env = process.env): string[] {
  return requiredSecrets(config).map((s) => env[s.name] ?? "").filter((v) => v.trim() !== "");
}

/** The value of one workspace secret; throws naming the variable when it isn't set. */
export function secret(config: Config, workspaceId: string, key: string, env: Env = process.env): string {
  const ref = requiredSecrets(config).find((s) => s.workspaceId === workspaceId && s.key === key);
  const value = ref === undefined ? undefined : env[ref.name];
  if (ref === undefined || value === undefined || value.trim() === "") {
    throw new Error(ref === undefined ? `workspace ${workspaceId} names no ${key} secret in nightcrawler.yml` : `missing environment variable ${ref.name}`);
  }
  return value;
}
