/**
 * Tripwires (docs/architecture.md §8 and §18): paths and added content that can run code during a build or
 * steal secrets. Sentinel flags them in incoming commits; the guard refuses them in Tirion's diffs.
 */
export const TRIPWIRE_PATHS: readonly string[] = [
  ".github/workflows/**",
  "mvnw",
  "mvnw.cmd",
  ".mvn/wrapper/**",
  "gradlew",
  "gradlew.bat",
  "gradle/wrapper/**",
  ".husky/**",
  ".git/hooks/**",
  ".githooks/**",
  ".vscode/tasks.json",
  "**/Dockerfile*",
  ".npmrc",
  "**/.npmrc",
];

export interface ContentTripwire {
  readonly id: string;
  readonly detail: string;
  /** Which files the rule applies to (`*` for any). */
  readonly files: (filePath: string) => boolean;
  readonly matches: (line: string) => boolean;
}

const isWorkflow = (p: string): boolean => p.startsWith(".github/workflows/");
const isPom = (p: string): boolean => p === "pom.xml" || p.endsWith("/pom.xml");
const isPackageJson = (p: string): boolean => p === "package.json" || p.endsWith("/package.json");
const isWrapperProps = (p: string): boolean => p.endsWith("maven-wrapper.properties") || p.endsWith("gradle-wrapper.properties");

/** True when `line` holds the command `tool` piped into a shell (`curl ... | sh`). */
function pipedToShell(line: string, tools: readonly string[]): boolean {
  const pipe = line.indexOf("|");
  if (pipe < 0 || !tools.some((t) => line.slice(0, pipe).includes(t))) {
    return false;
  }
  const after = line.slice(pipe + 1).trimStart();
  return ["sh", "bash", "zsh", "sudo sh", "sudo bash"].some((s) => after === s || after.startsWith(`${s} `));
}

export const CONTENT_TRIPWIRES: readonly ContentTripwire[] = [
  { id: "pull_request_target", detail: "adds a pull_request_target trigger", files: isWorkflow, matches: (l) => l.includes("pull_request_target") },
  { id: "secret_in_workflow", detail: "uses a secret inside a workflow", files: isWorkflow, matches: (l) => l.includes("${{ secrets.") },
  { id: "pipe_to_shell", detail: "pipes a download into a shell", files: () => true, matches: (l) => pipedToShell(l, ["curl ", "wget "]) },
  { id: "distribution_url", detail: "changes a build wrapper's distributionUrl", files: isWrapperProps, matches: (l) => l.includes("distributionUrl") },
  {
    id: "build_plugin",
    detail: "adds a build plugin that runs code",
    files: isPom,
    matches: (l) => l.includes("exec-maven-plugin") || l.includes("maven-antrun-plugin"),
  },
  {
    id: "repository",
    detail: "adds a Maven repository",
    files: isPom,
    matches: (l) => l.includes("<repository>") || l.includes("<pluginRepository>"),
  },
  {
    id: "lifecycle_script",
    detail: "adds an npm lifecycle script",
    files: isPackageJson,
    matches: (l) => ["preinstall", "install", "postinstall", "prepare"].some((s) => l.includes(`"${s}"`)),
  },
];

/** The content tripwires one added line of one file trips. */
export function contentTripwires(filePath: string, line: string): ContentTripwire[] {
  return CONTENT_TRIPWIRES.filter((t) => t.files(filePath) && t.matches(line));
}
