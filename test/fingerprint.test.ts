import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  caseId,
  compileSignature,
  findingFingerprint,
  parseCompileError,
  prReviewSignature,
  signatureFor,
  testSignature,
  upgradeSignature,
} from "../src/store/fingerprint.js";

describe("case fingerprints (SPEC §7)", () => {
  it("is 12 hex chars and stable", () => {
    const id = caseId("petclinic-team", "petclinic-night", "test_failure", "a,b");
    expect(id).toMatch(/^[0-9a-f]{12}$/);
    expect(caseId("petclinic-team", "petclinic-night", "test_failure", "a,b")).toBe(id);
  });

  it("is the first 12 hex chars of SHA-256 over the NUL-joined parts", () => {
    const expected = createHash("sha256").update("ws\u0000repo\u0000test_failure\u0000a,b").digest("hex").slice(0, 12);
    expect(caseId("ws", "repo", "test_failure", "a,b")).toBe(expected);
  });

  it("keeps a finding fingerprint 40 hex chars long, from SHA-256", () => {
    const id = findingFingerprint("S2259", "src/A.java", "a = b");
    expect(id).toMatch(/^[0-9a-f]{40}$/);
    expect(id).toBe(createHash("sha256").update("S2259\u0000src/A.java\u0000a = b").digest("hex").slice(0, 40));
  });

  it("differs per workspace, repo and kind", () => {
    const base = caseId("ws-a", "repo", "test_failure", "sig");
    expect(caseId("ws-b", "repo", "test_failure", "sig")).not.toBe(base);
    expect(caseId("ws-a", "repo2", "test_failure", "sig")).not.toBe(base);
    expect(caseId("ws-a", "repo", "compile_error", "sig")).not.toBe(base);
  });

  it("does not let parts run into each other", () => {
    expect(caseId("ab", "c", "k", "s")).not.toBe(caseId("a", "bc", "k", "s"));
  });

  it("gives the same compile case when only line numbers move", () => {
    const before = parseCompileError("[ERROR] /src/main/java/Owner.java:[12,5] cannot find symbol");
    const after = parseCompileError("[ERROR] /src/main/java/Owner.java:[48,9] cannot find symbol");
    expect(before).toBeDefined();
    expect(after).toBeDefined();
    expect(compileSignature(before!)).toBe(compileSignature(after!));
  });

  it("parses javac-style errors and ignores other lines", () => {
    expect(parseCompileError("src/Foo.java:12: error: ';' expected")).toEqual({ file: "src/Foo.java", code: "';' expected" });
    expect(parseCompileError("[INFO] BUILD FAILURE")).toBeUndefined();
  });

  it("rejects near-miss error lines", () => {
    expect(parseCompileError("[ERROR]/src/A.java:[1,2] x")).toBeUndefined();
    expect(parseCompileError("[ERROR] /src/A.java:[1] x")).toBeUndefined();
    expect(parseCompileError("[ERROR] /src/A.java:[1,2]x")).toBeUndefined();
    expect(parseCompileError("[ERROR] noext:[1,2] x")).toBeUndefined();
    expect(parseCompileError("src/A.java:x: error: y")).toBeUndefined();
    expect(parseCompileError("src/A.java:3: warning: y")).toBeUndefined();
    expect(parseCompileError("C:/src/A.java:3: error: bad")).toEqual({ file: "C:/src/A.java", code: "bad" });
  });

  it("parses long hostile Maven lines quickly (no backtracking)", () => {
    const hostile = `[ERROR] ${"a".repeat(50_000)}${".a:[1,".repeat(20_000)}`;
    const start = performance.now();
    expect(parseCompileError(hostile)).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(200);
  });

  it("parses long hostile javac lines quickly (no backtracking)", () => {
    const hostile = `${"a.b:1:".repeat(20_000)} warning`;
    const start = performance.now();
    expect(parseCompileError(hostile)).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(200);
  });

  it("normalizes numbers inside the error text and path prefixes", () => {
    expect(compileSignature({ code: "expected 2 args", file: "./src/A.java" })).toBe(
      compileSignature({ code: "expected  3 args", file: "src/A.java" }),
    );
  });

  it("sorts and de-duplicates failing tests", () => {
    expect(testSignature(["b.T.two", "a.T.one", "b.T.two", " "])).toBe("a.T.one,b.T.two");
    expect(testSignature(["a", "b"])).toBe(testSignature(["b", "a"]));
  });

  it("formats upgrade, PR review and finding signatures", () => {
    expect(upgradeSignature({ group: "org.x", artifact: "y", from: "1.0", to: "1.1" })).toBe("org.x:y@1.0->1.1");
    expect(prReviewSignature(12, "abc")).toBe("pr:12:abc");
    expect(findingFingerprint("S2259", "src/A.java", "a  =\n b")).toBe(findingFingerprint("S2259", "./src/A.java", "a = b"));
  });

  it("builds the signature for each kind from recorded fields", () => {
    expect(signatureFor("test_failure", { failingTests: ["z", "a"] })).toBe("a,z");
    expect(signatureFor("sonar_issue", { issueKey: "AX1" })).toBe("AX1");
    expect(signatureFor("security_alert", { ref: "9e1f0aa", checkId: "tripwire" })).toBe("sec:9e1f0aa:tripwire");
    expect(() => signatureFor("test_failure", { failingTests: [] })).toThrow(/failingTests/);
    expect(() => signatureFor("sonar_issue", {})).toThrow(/issueKey/);
  });
});
