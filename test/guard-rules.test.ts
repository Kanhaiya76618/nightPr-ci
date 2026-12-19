import { describe, expect, it } from "vitest";
import { matchGlob } from "../src/guard/glob.js";
import {
  DEFAULT_FORBIDDEN_PATHS,
  checkBranch,
  checkChangeSet,
  checkDiffCap,
  checkExistingTestEdit,
  checkForbiddenPath,
  checkScreenedFirst,
  checkTripwirePath,
  checkUntrustedWrite,
  type GuardPolicy,
} from "../src/guard/rules.js";

const policy: GuardPolicy = {
  maxDiffLines: 200,
  forbiddenPaths: DEFAULT_FORBIDDEN_PATHS,
  testPaths: ["src/test/**"],
};

describe("matchGlob", () => {
  it("matches *, ? and ** by path segment", () => {
    expect(matchGlob("**/*.pem", "a/b/c.pem")).toBe(true);
    expect(matchGlob("**/*.pem", "c.pem")).toBe(true);
    expect(matchGlob("*.pem", "a/c.pem")).toBe(false);
    expect(matchGlob("src/test/**", "src/test/java/A.java")).toBe(true);
    expect(matchGlob("src/test/**", "src/main/A.java")).toBe(false);
    expect(matchGlob("**/secrets/**", "deploy/secrets/x.txt")).toBe(true);
    expect(matchGlob("gradle?", "gradlew")).toBe(true);
    expect(matchGlob("**/Dockerfile*", "docker/Dockerfile.dev")).toBe(true);
  });

  it("stays fast on hostile patterns and paths", () => {
    const start = performance.now();
    expect(matchGlob(`${"*".repeat(40)}b`, "a".repeat(5_000))).toBe(false);
    expect(matchGlob(`${"**/".repeat(30)}x`, `${"a/".repeat(2_000)}y`)).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("guard rules (SPEC §8)", () => {
  it("refuses forbidden paths: .env, keys, certificates and secrets folders", () => {
    for (const p of [".env", "config/.env.local", "certs/server.pem", "id.key", "ops/secrets/db.txt"]) {
      expect(checkForbiddenPath(p, policy), p).toMatchObject({ rule: "forbidden_path" });
    }
    expect(checkForbiddenPath("src/main/java/Owner.java", policy)).toBeUndefined();
  });

  it("refuses path traversal and absolute paths as forbidden", () => {
    expect(checkForbiddenPath("../other/file", policy)).toMatchObject({ rule: "forbidden_path" });
    expect(checkForbiddenPath("/etc/passwd", policy)).toMatchObject({ rule: "forbidden_path" });
  });

  it("keeps existing tests read-only but allows new test files", () => {
    expect(checkExistingTestEdit({ path: "src/test/java/OwnerTests.java", status: "M" }, policy)).toMatchObject({
      rule: "existing_test_edit",
    });
    expect(checkExistingTestEdit({ path: "src/test/java/OwnerTests.java", status: "D" }, policy)).toBeDefined();
    expect(checkExistingTestEdit({ path: "src/test/java/NewBugTest.java", status: "A" }, policy)).toBeUndefined();
    expect(checkExistingTestEdit({ path: "src/main/java/Owner.java", status: "M" }, policy)).toBeUndefined();
  });

  it("treats test config as an existing test, even outside test paths", () => {
    expect(checkExistingTestEdit({ path: "vitest.config.ts", status: "M" }, policy)).toBeDefined();
    expect(checkExistingTestEdit({ path: "pytest.ini", status: "M" }, policy)).toBeDefined();
    expect(checkExistingTestEdit({ path: "src/test/resources/application-test.properties", status: "M" }, policy)).toBeDefined();
  });

  it("refuses diffs over the cap", () => {
    expect(checkDiffCap(200, policy)).toBeUndefined();
    expect(checkDiffCap(201, policy)).toMatchObject({ rule: "diff_cap", detail: "201 changed lines; the cap is 200" });
  });

  it("allows commits only on nightcrawler/* and night-integration", () => {
    expect(checkBranch("nightcrawler/3523ccf763b4")).toBeUndefined();
    expect(checkBranch("nightcrawler/evidence")).toBeUndefined();
    expect(checkBranch("night-integration")).toBeUndefined();
    for (const b of ["main", "master", "nightcrawler/", "nightcrawler/../main", "refs/heads/main", "nightcrawler/a b"]) {
      expect(checkBranch(b), b).toMatchObject({ rule: "branch_scope" });
    }
  });

  it("keeps Tirion off tripwire paths", () => {
    for (const p of [".github/workflows/ci.yml", "mvnw", ".mvn/wrapper/maven-wrapper.properties", "gradlew",
      "gradle/wrapper/gradle-wrapper.jar", ".husky/pre-commit", ".git/hooks/pre-push", ".vscode/tasks.json",
      "docker/Dockerfile", ".npmrc"]) {
      expect(checkTripwirePath(p), p).toMatchObject({ rule: "tripwire_path" });
    }
    expect(checkTripwirePath("src/main/java/Owner.java")).toBeUndefined();
  });

  it("refuses Docker, Tirion or Chromium before a clear Screen verdict", () => {
    expect(checkScreenedFirst(undefined)).toMatchObject({ rule: "screen_first", detail: "no Screen verdict yet" });
    expect(checkScreenedFirst("quarantine")).toMatchObject({ rule: "screen_first" });
    expect(checkScreenedFirst("caution")).toBeUndefined();
    expect(checkScreenedFirst("clear")).toBeUndefined();
  });

  it("offers no write tool to a case flagged for prompt injection", () => {
    expect(checkUntrustedWrite(true, true)).toMatchObject({ rule: "untrusted_text" });
    expect(checkUntrustedWrite(true, false)).toBeUndefined();
    expect(checkUntrustedWrite(false, true)).toBeUndefined();
  });
});

describe("checkChangeSet (re-check after every Tirion run)", () => {
  const ok = { path: "src/main/java/Owner.java", added: 3, removed: 0, status: "M" as const };

  it("passes a small fix on a case branch", () => {
    expect(checkChangeSet({ files: [ok] }, "nightcrawler/abc123def456", policy)).toEqual([]);
  });

  it("reports every violation at once", () => {
    const files = [
      ok,
      { path: "src/test/java/OwnerTests.java", added: 1, removed: 1, status: "M" as const },
      { path: ".github/workflows/ci.yml", added: 1, removed: 0, status: "M" as const },
      { path: ".env", added: 1, removed: 0, status: "A" as const },
      { path: "src/main/java/Big.java", added: 300, removed: 0, status: "A" as const },
    ];
    const rules = checkChangeSet({ files }, "main", policy).map((v) => v.rule);
    expect(rules).toEqual(["branch_scope", "diff_cap", "existing_test_edit", "tripwire_path", "forbidden_path"]);
  });

  it("refuses build plugins, repositories and lifecycle scripts added in content", () => {
    const pom = { path: "pom.xml", added: 2, removed: 0, status: "M" as const,
      addedLines: ["<artifactId>exec-maven-plugin</artifactId>"] };
    const pkg = { path: "package.json", added: 1, removed: 0, status: "M" as const, addedLines: ['"postinstall": "node x.js",'] };
    const rules = checkChangeSet({ files: [pom, pkg] }, "nightcrawler/abc123def456", policy).map((v) => v.rule);
    expect(rules).toEqual(["tripwire_content", "tripwire_content"]);
  });
});
