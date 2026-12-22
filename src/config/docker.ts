import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

/**
 * The docker binary, resolved once to an absolute path and never looked up on PATH (typescript:S4036: a PATH
 * entry someone else controls could run their program with our Docker access). `NC_DOCKER_PATH` wins when set;
 * otherwise the first of a fixed list of known install locations that exists.
 */
export const DOCKER_LOCATIONS: readonly string[] = ["/usr/local/bin/docker", "/opt/homebrew/bin/docker", "/usr/bin/docker"];

export type DockerBinary = { readonly path: string } | { readonly error: string };

type Env = Readonly<Record<string, string | undefined>>;

export function isExecutableFile(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

export function findDocker(env: Env = process.env, isExecutable: (file: string) => boolean = isExecutableFile): DockerBinary {
  const configured = env["NC_DOCKER_PATH"];
  if (configured !== undefined && configured.trim() !== "") {
    if (!path.isAbsolute(configured)) {
      return { error: "NC_DOCKER_PATH must be an absolute path to the docker binary" };
    }
    return isExecutable(configured) ? { path: configured } : { error: `NC_DOCKER_PATH points to ${configured}, which is not an executable file` };
  }
  const found = DOCKER_LOCATIONS.find((p) => isExecutable(p));
  return found === undefined ? { error: `docker not found in ${DOCKER_LOCATIONS.join(", ")}; set NC_DOCKER_PATH` } : { path: found };
}

export function requireDocker(binary: DockerBinary): string {
  if ("error" in binary) {
    throw new Error(binary.error);
  }
  return binary.path;
}

let resolved: DockerBinary | undefined;

/** Resolved once per process (at start-up, on first use) from the process environment. */
export function dockerBinary(): DockerBinary {
  resolved ??= findDocker();
  return resolved;
}
