import path from "node:path";
import { assertSecrets, loadDotenv, secretValues } from "../config/secrets.js";
import { registerSecretValues } from "../log/night-log.js";
import type { Config } from "../schemas/config.js";

/**
 * Live start-up: read `<root>/.env` once (variables already set win), fail fast naming any missing secret,
 * and hand every secret value to the log writer so it is scrubbed from every line.
 */
export function prepareLiveSecrets(root: string, config: Config, env: Record<string, string | undefined> = process.env): { badLines: readonly number[] } {
  const { badLines } = loadDotenv(path.join(root, ".env"), env);
  assertSecrets(config, env);
  registerSecretValues(secretValues(config, env));
  return { badLines };
}
