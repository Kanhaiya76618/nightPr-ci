import { matchesAny } from "./glob.js";
import { TRIPWIRE_PATHS, contentTripwires } from "./tripwires.js";

/** One refused action, with the rule that refused it. Never carries a secret value. */
export interface Violation {
  readonly rule: GuardRule;
  readonly detail: string;
  readonly path?: string;
}

export type GuardRule =
  | "forbidden_path"
  | "existing_test_edit"
  | "diff_cap"
  | "branch_scope"
  | "tripwire_path"
  | "tripwire_content"
  | "screen_first"
  | "untrusted_text"
  | "workspace_scope"
  | "tool_not_allowed"
  | "proof_non_test"
  | "proof_no_test"
  | "proof_path"
  | "proof_test_changed"
  | "check_disabled";

export interface GuardPolicy {
  readonly maxDiffLines: number;
  readonly forbiddenPaths: readonly string[];
  readonly testPaths: readonly string[];
}

/** Always forbidden, on top of a repo's `guard.forbiddenPaths`. */
export const DEFAULT_FORBIDDEN_PATHS: readonly string[] = [
  ".env",
  "**/.env",
  "**/.env.*",
  "**/*.pem",
  "**/*.key",
  "**/secrets/**",
  "**/.git-credentials",
];

/** Test configuration counts as an existing test wherever it lives. */
export const TEST_CONFIG_PATHS: readonly string[] = [
  "**/jest.config.*",
  "**/vitest.config.*",
  "**/pytest.ini",
  "**/karma.conf.*",
  "**/src/test/resources/**",
];

export const DEFAULT_MAX_DIFF_LINES = 200;

export function checkForbiddenPath(filePath: string, policy: GuardPolicy): Violation | undefined {
  const segments = filePath.split("/");
  if (filePath.startsWith("/") || segments.includes("..")) {
    return { rule: "forbidden_path", path: filePath, detail: "path leaves the repository" };
  }
  const hit = matchesAny([...DEFAULT_FORBIDDEN_PATHS, ...policy.forbiddenPaths], filePath);
  return hit === undefined ? undefined : { rule: "forbidden_path", path: filePath, detail: `matches ${hit}` };
}

export interface ChangedFile {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  /** A = added, M = modified, D = deleted (from `git diff --name-status`). */
  readonly status?: "A" | "M" | "D";
  readonly addedLines?: readonly string[];
}

/** Existing tests and test config are read-only; new test files are allowed. */
export function checkExistingTestEdit(file: Pick<ChangedFile, "path" | "status">, policy: GuardPolicy): Violation | undefined {
  if (file.status === "A") {
    return undefined;
  }
  const hit = matchesAny([...policy.testPaths, ...TEST_CONFIG_PATHS], file.path);
  return hit === undefined ? undefined : { rule: "existing_test_edit", path: file.path, detail: `existing test or test config (${hit}) is read-only` };
}

export function checkDiffCap(changedLines: number, policy: Pick<GuardPolicy, "maxDiffLines">): Violation | undefined {
  return changedLines > policy.maxDiffLines
    ? { rule: "diff_cap", detail: `${changedLines} changed lines; the cap is ${policy.maxDiffLines}` }
    : undefined;
}

const SAFE_BRANCH_CHARS = new Set("abcdefghijklmnopqrstuvwxyz0123456789-_.");

/** Commits go only to `nightcrawler/<name>` or `night-integration`, never the default branch. */
export function checkBranch(branch: string): Violation | undefined {
  if (branch === "night-integration") {
    return undefined;
  }
  const name = branch.startsWith("nightcrawler/") ? branch.slice("nightcrawler/".length) : "";
  const safe = name.length > 0 && !name.includes("..") && [...name].every((c) => SAFE_BRANCH_CHARS.has(c));
  return safe ? undefined : { rule: "branch_scope", detail: `branch ${branch} is outside nightcrawler/* and night-integration` };
}

export function checkTripwirePath(filePath: string): Violation | undefined {
  const hit = matchesAny(TRIPWIRE_PATHS, filePath);
  return hit === undefined ? undefined : { rule: "tripwire_path", path: filePath, detail: `tripwire path ${hit} is off limits` };
}

export function checkTripwireContent(file: Pick<ChangedFile, "path" | "addedLines">): Violation[] {
  const ids = new Set((file.addedLines ?? []).flatMap((line) => contentTripwires(file.path, line)).map((t) => t.detail));
  return [...ids].map((detail) => ({ rule: "tripwire_content", path: file.path, detail }));
}

/** Comments that switch off a target's formatter, linter or analyzer (matched case-insensitively). */
export const CHECK_OFF_MARKERS: readonly string[] = [
  "@formatter:off", "spotless:off", "checkstyle:off", "checkstyle-off", "eslint-disable", "prettier-ignore", "nosonar", "noinspection",
];

/** The target's checks are never skipped or turned off: no added line may switch one off. */
export function checkChecksKept(file: Pick<ChangedFile, "path" | "addedLines">): Violation | undefined {
  const hit = (file.addedLines ?? []).flatMap((line) => CHECK_OFF_MARKERS.filter((m) => line.toLowerCase().includes(m)))[0];
  return hit === undefined ? undefined : { rule: "check_disabled", path: file.path, detail: `adds "${hit}": the project's checks are never turned off` };
}

/** Docker, Tirion and Chromium run only after Screen, and never on a quarantined case. */
export function checkScreenedFirst(verdict: "clear" | "caution" | "quarantine" | undefined): Violation | undefined {
  if (verdict === undefined) {
    return { rule: "screen_first", detail: "no Screen verdict yet" };
  }
  return verdict === "quarantine" ? { rule: "screen_first", detail: "the case is quarantined: nothing from it runs" } : undefined;
}

/** A case flagged for prompt injection runs its model steps with no write tools. */
export function checkUntrustedWrite(untrustedText: boolean, mutating: boolean): Violation | undefined {
  return untrustedText && mutating
    ? { rule: "untrusted_text", detail: "case text was flagged for prompt injection: no write tools" }
    : undefined;
}

/** Why the Fixer may not change an existing file, whatever the change; undefined when it may. */
export function checkFixablePath(filePath: string, policy: GuardPolicy): Violation | undefined {
  return checkTripwirePath(filePath) ?? checkForbiddenPath(filePath, policy) ?? checkExistingTestEdit({ path: filePath, status: "M" }, policy);
}

/**
 * Proof-first (SPEC §8): a proof diff may only add new test files. Any change to a non-test file, any edit to
 * an existing test, and a diff with no new test at all are refused, as are forbidden and tripwire paths.
 */
export function checkProofChangeSet(changeSet: { readonly files: readonly ChangedFile[] }, policy: GuardPolicy): Violation[] {
  const perFile = changeSet.files.flatMap((f): (Violation | undefined)[] => {
    const isTest = matchesAny(policy.testPaths, f.path) !== undefined;
    return [
      isTest ? checkExistingTestEdit(f, policy) : { rule: "proof_non_test", path: f.path, detail: "a proof may only add a new test file" },
      checkForbiddenPath(f.path, policy),
      checkTripwirePath(f.path),
      checkChecksKept(f),
    ];
  });
  const added = changeSet.files.some((f) => f.status === "A" && matchesAny(policy.testPaths, f.path) !== undefined);
  const none: Violation[] = added ? [] : [{ rule: "proof_no_test", detail: "the proof added no new test file" }];
  const violations = perFile.filter((v): v is Violation => v !== undefined);
  return violations.length > 0 ? violations : none;
}

/**
 * Where a repo_bug's proof test may be written: a plain relative path (no `..`, `.`, empty segment, backslash or NUL)
 * under a test folder, not test configuration, not forbidden, not a tripwire.
 */
export function checkProofPath(testPath: string, policy: GuardPolicy): Violation | undefined {
  const bad = (detail: string): Violation => ({ rule: "proof_path", path: testPath, detail });
  const segments = testPath.split("/");
  if (testPath.startsWith("/") || testPath.includes("\\") || testPath.includes("\0") || segments.some((s) => s === "" || s === "." || s === "..")) {
    return bad("not a plain relative path inside the repository");
  }
  if (matchesAny(policy.testPaths, testPath) === undefined) {
    return bad("not under a test folder");
  }
  if (matchesAny(TEST_CONFIG_PATHS, testPath) !== undefined) {
    return bad("test configuration, not a test");
  }
  const other = checkForbiddenPath(testPath, policy) ?? checkTripwirePath(testPath);
  return other === undefined ? undefined : bad(other.detail);
}

/** A file's lines as `git diff` lists them added (a final newline adds no line). */
function contentLines(content: string): string[] {
  const lines = content.split("\n");
  return lines.at(-1) === "" ? lines.slice(0, -1) : lines;
}

/**
 * A repo_bug's proof test is the fix's regression test: the Fixer may not delete, leave out or edit it. The change
 * must add it exactly as it was proved.
 */
export function checkProofKept(
  changeSet: { readonly files: readonly ChangedFile[] },
  proof: { readonly testPath: string; readonly content: string },
): Violation | undefined {
  const file = changeSet.files.find((f) => f.path === proof.testPath);
  const bad = (detail: string): Violation => ({ rule: "proof_test_changed", path: proof.testPath, detail });
  if (file === undefined || file.status === "D") {
    return bad("the proof test is not in the change: the Fixer may not delete it");
  }
  const expected = contentLines(proof.content);
  const added = file.addedLines;
  const sameLines = added === undefined ? file.added === expected.length : added.length === expected.length && added.every((l, i) => l === expected[i]);
  return file.status === "A" && file.removed === 0 && sameLines ? undefined : bad("the proof test was changed: the Fixer may not edit it");
}

/** The guard's re-check of a ChangeSet after every Tirion run, whatever Tirion reported. */
export function checkChangeSet(changeSet: { readonly files: readonly ChangedFile[] }, branch: string, policy: GuardPolicy): Violation[] {
  const lines = changeSet.files.reduce((n, f) => n + f.added + f.removed, 0);
  const perFile = changeSet.files.flatMap((f) => [
    checkExistingTestEdit(f, policy),
    checkTripwirePath(f.path),
    checkForbiddenPath(f.path, policy),
    ...checkTripwireContent(f),
    checkChecksKept(f),
  ]);
  return [checkBranch(branch), checkDiffCap(lines, policy), ...perFile].filter((v): v is Violation => v !== undefined);
}
