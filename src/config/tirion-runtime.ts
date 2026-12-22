import path from "node:path";
import { isExecutableFile } from "./docker.js";

/**
 * How the crew starts Tirion: its absolute path and the only variables of ours it gets besides its named secrets.
 * Tirion needs HOME (its own files), USER and the `claude` command on PATH (the Claude plan's login). PATH is built
 * from fixed folders plus the folder where `claude` and `tirion` were found, never copied from our environment.
 */
export interface TirionRuntime {
  /** Absolute path of `tirion` (the bare name when it was not found: running it then fails plainly). */
  readonly command: string;
  /** Absolute path of the `claude` CLI, when there is one. */
  readonly claude?: string;
  readonly env: Readonly<Record<string, string>>;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Non-secret variables copied as they are, when set. */
const COPIED = ["HOME", "USER", "TMPDIR", "LANG"] as const;
const SYSTEM_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];

export function findTirionRuntime(env: Env, isExecutable: (file: string) => boolean = isExecutableFile): TirionRuntime {
  const home = env["HOME"];
  const fixed = [...(home === undefined || home === "" ? [] : [path.join(home, ".local/bin")]), ...SYSTEM_DIRS];
  const searched = [...fixed, ...(env["PATH"] ?? "").split(path.delimiter).filter((dir) => path.isAbsolute(dir))];
  const find = (name: string): string | undefined => searched.map((dir) => path.join(dir, name)).find((file) => isExecutable(file));
  const tirion = find("tirion");
  const claude = find("claude");
  const found = [claude, tirion].flatMap((file) => (file === undefined ? [] : [path.dirname(file)]));
  const copied = COPIED.flatMap((name) => {
    const value = env[name];
    return value === undefined || value === "" ? [] : [[name, value] as const];
  });
  return {
    command: tirion ?? "tirion",
    ...(claude === undefined ? {} : { claude }),
    env: { ...Object.fromEntries(copied), PATH: [...new Set([...fixed, ...found])].join(path.delimiter) },
  };
}

let resolved: TirionRuntime | undefined;

/** Resolved once per process (at start-up, on first use) from the process environment. */
export function tirionRuntime(): TirionRuntime {
  resolved ??= findTirionRuntime(process.env);
  return resolved;
}
