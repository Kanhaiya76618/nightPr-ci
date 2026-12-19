import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { ConfigSchema, type Config } from "../schemas/config.js";

/** Load and validate `nightcrawler.yml`. Any problem stops start-up with a plain message. */
export function loadConfig(file: string): Config {
  let raw: unknown;
  try {
    raw = parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`${file} is not valid:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
