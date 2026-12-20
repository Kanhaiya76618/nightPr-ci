import { createHash } from "node:crypto";
import type { CaseKind } from "../schemas/case.js";

/**
 * Case ids are fingerprints (SPEC §7): `sha256(workspaceId + repo + kind + normalizedSignature)`, first 12 hex
 * chars. The parts are joined with a NUL byte so ("ab", "c") and ("a", "bc") never produce the same id.
 */
export function caseId(workspaceId: string, repo: string, kind: string, normalizedSignature: string): string {
  return sha256([workspaceId, repo, kind, normalizedSignature].join("\u0000")).slice(0, CASE_ID_LENGTH);
}

/** Hex length of a case id. */
export const CASE_ID_LENGTH = 12;
/** Hex length of a finding fingerprint (kept at its earlier length). */
export const FINDING_ID_LENGTH = 40;

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Compile: first error code + file path, never line or column numbers. */
export function compileSignature(error: { code: string; file: string }): string {
  return `${normalizeCode(error.code)}@${normalizePath(error.file)}`;
}

/** Tests: the sorted, de-duplicated list of failing test ids. */
export function testSignature(failingTests: readonly string[]): string {
  return [...new Set(failingTests.map((t) => t.trim()).filter((t) => t.length > 0))]
    .sort((a, b) => a.localeCompare(b))
    .join(",");
}

/** Upgrade: `groupId:artifactId@from->to`. */
export function upgradeSignature(dep: { group: string; artifact: string; from: string; to: string }): string {
  return `${dep.group}:${dep.artifact}@${dep.from}->${dep.to}`;
}

export function sonarSignature(issueKey: string): string {
  return issueKey;
}

export function prReviewSignature(prNumber: number, headSha: string): string {
  return `pr:${prNumber}:${headSha}`;
}

export function securitySignature(ref: string, checkId: string): string {
  return `sec:${ref}:${checkId}`;
}

export function learnSignature(repo: string, lastMergedPr: number): string {
  return `learn:${repo}:${lastMergedPr}`;
}

/** A finding (and a repo bug case): `sha256(rule or pattern + file + normalized snippet)`, first 40 hex chars. */
export function findingFingerprint(ruleOrPattern: string, file: string, snippet: string): string {
  return sha256([ruleOrPattern, normalizePath(file), normalizeSnippet(snippet)].join("\u0000")).slice(0, FINDING_ID_LENGTH);
}

/**
 * Parse one Maven/javac error line such as `[ERROR] /src/Foo.java:[12,5] cannot find symbol` or
 * `src/Foo.java:12: error: cannot find symbol`. Returns undefined when the line is not an error.
 */
export function parseCompileError(line: string): { code: string; file: string } | undefined {
  // Parsed by hand, not with one big regex, so a hostile log line can't make it backtrack (typescript:S8786).
  const text = line.trim();
  return parseMavenError(text) ?? parseJavacError(text);
}

const MAVEN_PREFIX = "[ERROR]";
const JAVAC_MARKER = "error:";

/** `[ERROR] <file>:[<line>,<col>] <message>` */
function parseMavenError(text: string): { code: string; file: string } | undefined {
  if (!text.startsWith(MAVEN_PREFIX)) {
    return undefined;
  }
  const afterPrefix = text.slice(MAVEN_PREFIX.length);
  const body = afterPrefix.trimStart();
  const open = body.indexOf(":[");
  const close = open < 0 ? -1 : body.indexOf("]", open);
  if (body.length === afterPrefix.length || close < 0) {
    return undefined;
  }
  const file = body.slice(0, open);
  const position = body.slice(open + 2, close).split(",");
  const rest = body.slice(close + 1);
  const code = rest.trimStart();
  const valid =
    !/\s/.test(file) && isSourceFile(file) && position.length === 2 && position.every(isDigits) && code.length > 0 && code.length < rest.length;
  return valid ? { file, code } : undefined;
}

/** `<file>:<line>: error: <message>` */
function parseJavacError(text: string): { code: string; file: string } | undefined {
  const firstSpace = text.search(/\s/);
  const head = firstSpace < 0 ? text : text.slice(0, firstSpace);
  // The file has no whitespace, so it ends at one of the colons in the first word: try each in turn.
  for (let colon = head.indexOf(":"); colon >= 0; colon = head.indexOf(":", colon + 1)) {
    const file = text.slice(0, colon);
    const lineEnd = text.indexOf(":", colon + 1);
    if (!isSourceFile(file) || lineEnd < 0 || !isDigits(text.slice(colon + 1, lineEnd))) {
      continue;
    }
    const afterLine = text.slice(lineEnd + 1).trimStart();
    if (afterLine.startsWith(JAVAC_MARKER)) {
      const code = afterLine.slice(JAVAC_MARKER.length).trimStart();
      return code.length > 0 ? { file, code } : undefined;
    }
  }
  return undefined;
}

/** A path that ends in `.<word chars>` and has something before that dot (callers rule out whitespace). */
function isSourceFile(file: string): boolean {
  const dot = file.lastIndexOf(".");
  return dot > 0 && /^\w+$/.test(file.slice(dot + 1));
}

function isDigits(text: string): boolean {
  return /^\d+$/.test(text);
}

/** The normalized signature for a case of the given kind, from the recorded signature fields. */
export function signatureFor(kind: CaseKind, fields: Readonly<Record<string, unknown>>): string {
  switch (kind) {
    case "compile_error":
      return compileSignature({ code: str(fields, "code"), file: str(fields, "file") });
    case "test_failure":
    case "flaky_test":
      return testSignature(strList(fields, "failingTests"));
    case "dependency_break":
      return upgradeSignature({
        group: str(fields, "group"),
        artifact: str(fields, "artifact"),
        from: str(fields, "from"),
        to: str(fields, "to"),
      });
    case "sonar_issue":
      return sonarSignature(str(fields, "issueKey"));
    case "pr_review":
      return prReviewSignature(Number(fields["prNumber"]), str(fields, "headSha"));
    case "repo_bug":
      return findingFingerprint(str(fields, "rule"), str(fields, "file"), str(fields, "snippet"));
    case "security_alert":
      return securitySignature(str(fields, "ref"), str(fields, "checkId"));
    case "infra_error":
    case "repo_hunt":
    case "unknown":
      return str(fields, "summary");
  }
}

function normalizeCode(code: string): string {
  // Drop numbers (line refs, counts) and squeeze whitespace, so "error at line 12" is stable.
  return code.replace(/\d+/g, "#").replace(/\s+/g, " ").trim().toLowerCase();
}

function normalizePath(file: string): string {
  return file.replace(/\\/g, "/").replace(/:\[?\d+(,\d+)?\]?$/, "").replace(/^\.\//, "");
}

/**
 * Squeeze whitespace and replace literals (quoted strings and numbers) with placeholders, so the same bug keeps
 * its fingerprint when a line moves or a constant changes. One linear pass, no regex backtracking.
 */
function normalizeSnippet(snippet: string): string {
  let out = "";
  let i = 0;
  while (i < snippet.length) {
    const c = snippet.charAt(i);
    if (c === "\"" || c === "'") {
      i = skipQuoted(snippet, i);
      out += "S";
    } else if (c >= "0" && c <= "9" && !isWordChar(out.charAt(out.length - 1))) {
      while (i < snippet.length && /[\w.]/.test(snippet.charAt(i))) {
        i++;
      }
      out += "#";
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

function isWordChar(c: string): boolean {
  return c !== "" && /\w/.test(c);
}

/** Index just past the quoted literal that starts at `start` (an unclosed quote runs to the end). */
function skipQuoted(text: string, start: number): number {
  const quote = text.charAt(start);
  let i = start + 1;
  while (i < text.length && text.charAt(i) !== quote) {
    i += text.charAt(i) === "\\" ? 2 : 1;
  }
  return Math.min(i + 1, text.length);
}

function str(fields: Readonly<Record<string, unknown>>, key: string): string {
  const value = fields[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`signature field "${key}" must be a non-empty string`);
  }
  return value;
}

function strList(fields: Readonly<Record<string, unknown>>, key: string): string[] {
  const value = fields[key];
  if (!Array.isArray(value) || value.length === 0 || !value.every((v) => typeof v === "string")) {
    throw new Error(`signature field "${key}" must be a non-empty list of strings`);
  }
  return value as string[];
}
