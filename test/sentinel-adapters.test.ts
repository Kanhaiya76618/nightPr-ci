import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OSV_QUERYBATCH_URL, mirrorReachability, parseGitleaksReport, queryOsv, runGitleaks } from "../src/sentinel/adapters.js";

const coord = { ecosystem: "Maven" as const, name: "io.github.leetcrunch:scribejava-core", version: "8.3.3" };

describe("queryOsv", () => {
  it("posts a querybatch and returns ids in order", async () => {
    let sent: { url: string; body: unknown } | undefined;
    const fake = (async (url: string, init: RequestInit) => {
      sent = { url, body: JSON.parse(String(init.body)) };
      return Response.json({ results: [{ vulns: [{ id: "MAL-2025-2552", modified: "x" }] }, {}] });
    }) as unknown as typeof fetch;
    const ids = await queryOsv([coord, { ...coord, name: "a:b" }], fake);
    expect(ids).toEqual([["MAL-2025-2552"], []]);
    expect(sent?.url).toBe(OSV_QUERYBATCH_URL);
    expect(sent?.body).toEqual({ queries: [
      { package: { ecosystem: "Maven", name: coord.name }, version: "8.3.3" },
      { package: { ecosystem: "Maven", name: "a:b" }, version: "8.3.3" },
    ] });
  });

  it("throws on an HTTP error or a short answer, so callers hold the dependency", async () => {
    const err = (async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
    await expect(queryOsv([coord], err)).rejects.toThrow(/HTTP 503/);
    const short = (async () => Response.json({ results: [] })) as unknown as typeof fetch;
    await expect(queryOsv([coord], short)).rejects.toThrow(/0 results for 1/);
  });
});

describe("gitleaks", () => {
  const report = JSON.stringify([
    { File: "a.properties", RuleID: "github-pat", StartLine: 3, Commit: "abc", Secret: "ghp_REAL_LOOKING", Match: "token=ghp_REAL_LOOKING" },
  ]);

  it("keeps only file, rule, line and commit", () => {
    const leaks = parseGitleaksReport(report);
    expect(leaks).toEqual([{ file: "a.properties", rule: "github-pat", line: 3, commit: "abc" }]);
    expect(JSON.stringify(leaks)).not.toContain("ghp_");
  });

  it("runs the binary with --redact over the range and treats exit 1 as leaks found", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nc-fake-gitleaks-"));
    const fake = path.join(dir, "gitleaks");
    writeFileSync(path.join(dir, "report.json"), report);
    writeFileSync(fake, [
      "#!/bin/sh",
      `echo "$@" > "${dir}/args"`,
      'while [ "$1" != "--report-path" ]; do shift; done',
      `cp "${dir}/report.json" "$2"`,
      "exit 1",
    ].join("\n"));
    chmodSync(fake, 0o755);
    const leaks = await runGitleaks("/mirror.git", "base1", "head2", fake);
    expect(leaks).toHaveLength(1);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(path.join(dir, "args"), "utf8")).toMatch(/^git --log-opts=base1\.\.head2 --redact --report-format json --report-path \S+ \/mirror\.git/);
  });

  it("fails when gitleaks is missing", async () => {
    await expect(runGitleaks("/m.git", "a", "b", "/nonexistent/gitleaks")).rejects.toThrow();
  });
});

describe("mirrorReachability", () => {
  it("finds SHAs on a branch, refuses unknown ones, and can't judge other repos", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "nc-mirror-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "one");
    const sha = git("rev-parse", "HEAD");
    const reachable = mirrorReachability(repo, "owner/repo");
    expect(await reachable("Owner/Repo", sha)).toBe(true);
    expect(await reachable("owner/repo", "deadbeef".repeat(5))).toBe(false);
    expect(await reachable("actions/checkout", sha)).toBeUndefined();
  });
});
