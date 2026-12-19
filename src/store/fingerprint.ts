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
  const maven = /^\[ERROR\]\s+(\S+?\.\w+):\[\d+,\d+\]\s+(.+)$/.exec(line.trim());
  if (maven?.[1] !== undefined && maven[2] !== undefined) {
    return { file: maven[1], code: maven[2] };
  }
  const javac = /^(\S+?\.\w+):\d+:\s*error:\s*(.+)$/.exec(line.trim());
  if (javac?.[1] !== undefined && javac[2] !== undefined) {
    return { file: javac[1], code: javac[2] };
  }
  return undefined;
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

function normalizeSnippet(snippet: string): string {
  return snippet.replace(/\s+/g, " ").trim();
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
