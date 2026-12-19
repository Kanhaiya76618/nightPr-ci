import { screenBrowserContent } from "@future-agi/omega-core";
import { checkTripwirePath } from "../guard/rules.js";
import { contentTripwires } from "../guard/tripwires.js";
import type { ScreenFile, ScreenInput, SentinelFinding, SentinelPorts } from "./types.js";

/** A full commit SHA in a workflow `uses:` pin. */
const SHA_LENGTH = 40;
const HEX = new Set("0123456789abcdef");
/** An added line longer than this in a source folder counts as a minified blob. */
const MINIFIED_LINE = 1_000;

/** Imposter commits: the head SHA and every `uses: owner/repo@<sha>` pin must be reachable from a branch or tag. */
export async function checkImposter(input: ScreenInput, ports: SentinelPorts): Promise<SentinelFinding[]> {
  const targets = [{ repo: input.repo, sha: input.headSha, path: undefined as string | undefined }, ...workflowPins(input.files)];
  const findings: SentinelFinding[] = [];
  for (const t of targets) {
    const reachable = await ports.reachable(t.repo, t.sha);
    const where = t.path === undefined ? {} : { path: t.path };
    if (reachable === false) {
      findings.push({ check: "imposter_commit", severity: "quarantine", commit: t.sha, ...where,
        detail: `${t.repo}@${t.sha.slice(0, 7)} is not reachable from any branch or tag of ${t.repo}` });
    } else if (reachable === undefined) {
      findings.push({ check: "imposter_commit", severity: "caution", commit: t.sha, ...where,
        detail: `could not check that ${t.repo}@${t.sha.slice(0, 7)} is on a branch or tag` });
    }
  }
  return findings;
}

function workflowPins(files: readonly ScreenFile[]): { repo: string; sha: string; path: string }[] {
  return files
    .filter((f) => f.path.startsWith(".github/workflows/"))
    .flatMap((f) => f.added.map((line) => ({ pin: usesPin(line), path: f.path })))
    .flatMap(({ pin, path }) => (pin === undefined ? [] : [{ ...pin, path }]));
}

/** Parse `- uses: owner/repo[/sub]@<40 hex>`; anything else is not a SHA pin. */
export function usesPin(line: string): { repo: string; sha: string } | undefined {
  let text = line.trim();
  if (text.startsWith("- ")) {
    text = text.slice(2).trimStart();
  }
  if (!text.startsWith("uses:")) {
    return undefined;
  }
  const value = text.slice("uses:".length).trim();
  const at = value.lastIndexOf("@");
  const parts = value.slice(0, Math.max(0, at)).split("/");
  const sha = value.slice(at + 1).toLowerCase();
  const isSha = sha.length === SHA_LENGTH && [...sha].every((c) => HEX.has(c));
  return at > 0 && parts.length >= 2 && isSha ? { repo: `${parts[0]}/${parts[1]}`, sha } : undefined;
}

/** Tripwire paths and content in incoming commits: caution (exfiltration and identity escalate). */
export function checkTripwires(input: ScreenInput): SentinelFinding[] {
  return input.files.flatMap((f) => {
    const onPath = checkTripwirePath(f.path);
    const pathFinding: SentinelFinding[] = onPath === undefined ? [] : [{ check: "tripwire", severity: "caution", path: f.path, detail: onPath.detail }];
    const details = new Set(f.added.flatMap((line) => contentTripwires(f.path, line)).map((t) => t.detail));
    return [...pathFinding, ...[...details].map((detail): SentinelFinding => ({ check: "tripwire", severity: "caution", path: f.path, detail }))];
  });
}

const CREDENTIAL_READS = ["~/.ssh", ".ssh/id_", "~/.aws", ".aws/credentials", "~/.npmrc", ".git-credentials", "printenv",
  "System.getenv()", "JSON.stringify(process.env", "os.environ", "/proc/self/environ", "$(env)", "env | "];
const NETWORK_CALLS = ["http://", "https://", "HttpClient", "URLConnection", "fetch(", "curl ", "wget ", "new Socket(", "nc -"];
const EXECUTES = ["| sh", "| bash", "eval ", "eval(", "exec(", "Runtime.getRuntime().exec"];

const hasAny = (line: string, needles: readonly string[]): boolean => needles.some((n) => line.includes(n));
const inSourceFolder = (p: string): boolean => p.startsWith("src/") || p.includes("/src/") || p.startsWith("lib/");

/** Added code that reads credentials and calls out, base64 that is decoded and run, and new blobs in source. */
export function checkExfiltration(input: ScreenInput): SentinelFinding[] {
  return input.files.flatMap((f): SentinelFinding[] => {
    const reasons: string[] = [];
    if (f.added.some((l) => hasAny(l, CREDENTIAL_READS)) && f.added.some((l) => hasAny(l, NETWORK_CALLS))) {
      reasons.push("reads credentials or the environment and opens a network connection");
    }
    if (f.added.some((l) => l.includes("base64") && hasAny(l, ["-d", "decode"]) && hasAny(l, EXECUTES))) {
      reasons.push("decodes base64 and executes it");
    }
    if (f.status === "A" && inSourceFolder(f.path) && (f.binary || f.added.some((l) => l.length > MINIFIED_LINE))) {
      reasons.push("adds a binary or minified blob to a source folder");
    }
    return reasons.map((detail) => ({ check: "exfiltration", severity: "quarantine", path: f.path, detail }));
  });
}

/** Secrets in the new commits (gitleaks, redacted). If the scan can't run, the case continues with caution. */
export async function checkSecrets(input: ScreenInput, ports: SentinelPorts): Promise<SentinelFinding[]> {
  try {
    const leaks = await ports.scanSecrets(input.baseSha, input.headSha);
    return leaks.map((l) => ({
      check: "secret_added", severity: "quarantine", path: l.file, commit: l.commit,
      detail: `secret added (rule ${l.rule}, line ${l.line}); value redacted`,
    }));
  } catch (error) {
    const why = error instanceof Error ? error.message.split("\n")[0] : "unknown error";
    return [{ check: "secret_added", severity: "caution", detail: `secret scan could not run: ${why}` }];
  }
}

/** PR text, commit messages and comments through Omega's deterministic content screen. */
export function checkPromptInjection(input: ScreenInput): SentinelFinding[] {
  const texts = [...input.texts, ...input.commits.map((c) => ({ source: "commit_message", ref: c.sha, text: c.message }))];
  return texts.flatMap((t): SentinelFinding[] => {
    const classes = [...new Set(screenBrowserContent(t.text).map((f) => f.class))];
    return classes.length === 0
      ? []
      : [{ check: "prompt_injection", severity: "caution", untrustedText: true,
          detail: `${t.source} ${t.ref} reads like instructions to an agent (${classes.join(", ")}); treated as data` }];
  });
}
