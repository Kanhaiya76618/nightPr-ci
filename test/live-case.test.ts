import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SqliteOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { describe, expect, it } from "vitest";
import { realAdapters, runLiveCase, type LiveAdapters } from "../src/live/live-case.js";
import { NightLog } from "../src/log/night-log.js";
import { Paths } from "../src/paths.js";
import { candidatePayload } from "../src/schedule/sources.js";
import { ConfigSchema } from "../src/schemas/config.js";
import { loadCheckpoint } from "../src/workflow/checkpoint.js";
import { FakeGithub } from "./fake-github.js";
import { readLog, waitFor } from "./helpers.js";

/**
 * A live case end to end with a fake for each outside adapter: Docker (a sandbox that passes once the fix file
 * exists), Tirion (writes the fix), gitleaks, the SonarQube MCP Server, SonarQube Cloud and GitHub (a recorded
 * HTTP fake). git is real: a local bare "origin" stands in for the target repo, so the mirror, the worktree,
 * the ChangeSet and the push are the real code paths.
 */
const WS = "team-a";
const TOKEN = "github_pat_LIVECASETOKEN0123456789abcd";
const env = { NC_A_GITHUB_TOKEN: TOKEN, NC_A_MODEL_KEY: "model-key-value-123", NC_A_SONAR_TOKEN: "sonar-token-value-123" };
const config = ConfigSchema.parse({ workspaces: [{
  id: WS, members: [{ github: "alice", role: "owner" }],
  secrets: { githubToken: "NC_A_GITHUB_TOKEN", modelKey: "NC_A_MODEL_KEY", sonarToken: "NC_A_SONAR_TOKEN" },
  models: { detective: "anthropic:claude-sonnet-4-6" },
  repos: [{
    name: "pet", github: "o/r",
    sandbox: { image: "maven:3.9-eclipse-temurin-17", network: false, cpus: 2, memory: "3g" },
    commands: { build: "./mvnw -q -DskipTests compile", test: "./mvnw -q test" },
    sonar: { organization: "org", projectKey: "o_r", gate: "required" },
  }],
}] });

const DIAGNOSIS = JSON.stringify({ classification: "test_failure", why: "App.greet returns null", evidence: ["AppTests.works:12 expected"] });
const FIX_FILE = "src/main/java/Fix.java";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
}

/** A bare origin with `main` and a `night-integration` commit that breaks a test. Returns its path and that SHA. */
function makeOrigin(root: string, tripwire = false): { origin: string; head: string } {
  const work = path.join(root, "seed");
  mkdirSync(path.join(work, "src/main/java"), { recursive: true });
  git(root, "init", "-q", "-b", "main", work);
  writeFileSync(path.join(work, "src/main/java/App.java"), "class App { String greet() { return \"hi\"; } }\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "init");
  git(work, "checkout", "-q", "-b", "night-integration");
  writeFileSync(path.join(work, "src/main/java/App.java"), "class App { String greet() { return null; } }\n");
  if (tripwire) {
    mkdirSync(path.join(work, ".github/workflows"), { recursive: true });
    writeFileSync(path.join(work, ".github/workflows/ci.yml"), "on: push\njobs: {}\n");
    git(work, "add", "-A");
  }
  git(work, "commit", "-q", "-am", "greet returns null");
  const origin = path.join(root, "origin.git");
  git(root, "clone", "-q", "--bare", work, origin);
  return { origin, head: git(work, "rev-parse", "HEAD") };
}

interface Rig {
  readonly paths: Paths;
  readonly fake: FakeGithub;
  readonly origin: string;
  readonly payload: ReturnType<typeof candidatePayload>;
  readonly tirionCalls: string[];
  adapters(over?: Partial<LiveAdapters>): LiveAdapters;
}

function rig(tripwire = false): Rig {
  const root = mkdtempSync(path.join(tmpdir(), "nc-live-case-"));
  const { origin, head } = makeOrigin(root, tripwire);
  const fake = new FakeGithub();
  const tirionCalls: string[] = [];
  const payload = candidatePayload({
    workspaceId: WS, repo: "pet", kind: "test_failure", title: "AppTests.works fails on night-integration",
    signature: { failingTests: ["AppTests.works"] }, target: { ref: "night-integration", sha: head }, priority: "high",
  }, new Date("2026-12-19T18:00:00Z"));
  const sonarCloud = (url: URL): Response => (url.pathname === "/api/project_pull_requests/list"
    ? Response.json({ pullRequests: fake.pulls.map((p) => ({ key: String(p.number), commit: { sha: p.head.sha }, analysisDate: "2026-12-19T18:30:00+0000" })) })
    : Response.json({ projectStatus: { status: "OK", conditions: [] } }));
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "sonarcloud.io") {
      return sonarCloud(url);
    }
    if (url.hostname === "api.osv.dev") {
      return Response.json({ results: [] });
    }
    // The commit's author is a known maintainer with a verified signature, so Screen clears it.
    if (url.pathname.startsWith("/repos/o/r/commits/") && !url.pathname.includes("check-runs")) {
      return Response.json({ author: { login: "alice" }, commit: { verification: { verified: true, reason: "valid" } } });
    }
    if (url.pathname === "/repos/o/r/contributors") {
      return Response.json([{ login: "alice" }]);
    }
    return fake.fetch(input, init);
  }) as unknown as typeof fetch;
  const base: LiveAdapters = {
    run: async () => true,
    fetchImpl,
    remoteUrl: () => origin,
    sandbox: (_spec, worktree) => ({
      run: async () => (existsSync(path.join(worktree, FIX_FILE))
        ? { exitCode: 0, stdout: "BUILD SUCCESS", stderr: "", timedOut: false, durationMs: 5 }
        : { exitCode: 1, stdout: "[ERROR]   AppTests.works:12 expected: <hi> but was: <null>", stderr: "", timedOut: false, durationMs: 5 }),
    }) as unknown as ReturnType<LiveAdapters["sandbox"]>,
    tirion: async (options) => {
      tirionCalls.push(options.task);
      writeFileSync(path.join(options.worktree, FIX_FILE), "class Fix {}\n");
      const result = { final_text: "fixed", outcome: { status: "completed" }, exit_classification: "success" as const, session_id: "s-1" };
      return { result, sessionId: "s-1", exitCode: 0, attempts: 1 };
    },
    gitleaks: async () => [],
    sonarMcp: async (_server, use) => use(async () => []),
    detective: () => scriptedModel({ id: "nc-live-detective", turns: [DIAGNOSIS, DIAGNOSIS] }),
    sleep: async () => undefined,
    sonarMcpImage: "sonarsource/sonarqube-mcp:test",
    dockerBinary: { path: "/usr/local/bin/docker" },
  };
  return {
    paths: new Paths(path.join(root, "crew")), fake, origin, payload, tirionCalls,
    adapters: (over = {}) => ({ ...base, ...over }),
  };
}

async function run(r: Rig, adapters: LiveAdapters, runEnv: Record<string, string | undefined> = env) {
  const journal = await SqliteOmegaDurableTaskJournalStore.open(r.paths.journal);
  try {
    return await runLiveCase(r.payload, { paths: r.paths, config, journal, log: new NightLog(r.paths, WS), adapters, env: runEnv });
  } finally {
    journal.close();
  }
}

describe("a live case end to end (fakes for each adapter, real git)", () => {
  it("screens, reproduces, fixes, verifies and delivers through the same workflow and journal as replay", async () => {
    const r = rig();
    const outcome = await run(r, r.adapters());
    expect(outcome).toMatchObject({ status: "succeeded" });

    const branch = `nightcrawler/${r.payload.caseId}`;
    expect(r.tirionCalls).toHaveLength(1);
    expect(git(r.origin, "rev-parse", branch)).toMatch(/^[0-9a-f]{40}$/);
    expect(r.fake.pulls).toHaveLength(1);
    expect(r.fake.pulls[0]).toMatchObject({ base: { ref: "night-integration" }, head: { ref: branch }, merged: true });
    expect(r.fake.comments.get(1)).toHaveLength(1);
    expect(r.fake.labels.get(1)).toEqual(["nightcrawler"]);

    const events = readLog(r.paths, WS).filter((l) => l.event === "narrate").map((l) => l.detail);
    expect(events).toEqual(expect.arrayContaining(["Screen verdict: clear", "Reproduce: failed", "Classified as test_failure"]));
    const saved = loadCheckpoint(r.paths.checkpoint(WS, r.payload.caseId));
    expect(saved).toBeDefined();
    expect(readLog(r.paths, WS).map((l) => JSON.stringify(l)).join("\n")).not.toContain(TOKEN);
  }, 60_000);

  it("a crash mid-Verify, after GitHub accepted the PR, resumes with no duplicate side effect", async () => {
    const r = rig();
    // The process "dies" inside the PR call: GitHub opens the PR, the answer never comes back.
    const dying = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/repos/o/r/pulls" && init?.method === "POST") {
        void r.fake.fetch(input, init);
        return new Promise<Response>(() => undefined);
      }
      return r.adapters().fetchImpl(input, init);
    }) as unknown as typeof fetch;
    const journal1 = await SqliteOmegaDurableTaskJournalStore.open(r.paths.journal);
    void runLiveCase(r.payload, { paths: r.paths, config, journal: journal1, log: new NightLog(r.paths, WS), adapters: r.adapters({ fetchImpl: dying }), env });
    await waitFor(() => r.fake.pulls.length === 1, 30_000);

    const outcome = await run(r, r.adapters());
    journal1.close();
    expect(outcome).toMatchObject({ status: "succeeded" });
    expect(r.tirionCalls).toHaveLength(1);
    expect(r.fake.pulls).toHaveLength(1);
    const writes = r.fake.writes().map((w) => `${w.method} ${w.path.split("?")[0] ?? ""}`);
    expect(writes.filter((w) => w === "POST /repos/o/r/pulls")).toHaveLength(1);
    expect(writes.filter((w) => w.endsWith("/merge"))).toHaveLength(1);
    expect(r.fake.comments.get(1)).toHaveLength(1);
    expect(readLog(r.paths, WS).some((l) => l.event === "case.resumed")).toBe(true);
  }, 60_000);
});

describe("a live case parks in Needs you only for a real block", () => {
  it("quarantines a commit range where gitleaks finds a secret: nothing from it runs", async () => {
    const r = rig(true);
    const leak = { file: ".github/workflows/ci.yml", rule: "github-pat", line: 2, commit: "abc1234" };
    const outcome = await run(r, r.adapters({ gitleaks: async () => [leak] }));
    expect(outcome).toMatchObject({ status: "succeeded" });
    const narrated = readLog(r.paths, WS).filter((l) => l.event === "narrate").map((l) => l.detail);
    expect(narrated).toContain("Screen verdict: quarantine");
    expect(narrated).not.toContain("Reproduce: failed");
    expect(r.tirionCalls).toEqual([]);
    expect(r.fake.writes()).toEqual([]);
  }, 60_000);

  it("parks when an adapter is down, with the plain reason doctor gives", async () => {
    const r = rig();
    const outcome = await run(r, r.adapters({ run: async (command) => command !== "/usr/local/bin/docker" }));
    expect(outcome).toMatchObject({ status: "failed", retryable: false });
    expect(outcome.error).toContain("Docker is not running");
    expect(readLog(r.paths, WS).find((l) => l.event === "case.needs_person")?.detail).toContain("Docker is not running");
    expect(r.tirionCalls).toEqual([]);
    expect(r.fake.writes()).toEqual([]);
  });

  it("parks when a secret is missing, naming the variable and never a value", async () => {
    const r = rig();
    const outcome = await run(r, r.adapters(), { NC_A_GITHUB_TOKEN: TOKEN });
    expect(outcome).toMatchObject({ status: "failed", retryable: false });
    expect(outcome.error).toContain("NC_A_MODEL_KEY is not set");
    expect(outcome.error).not.toContain(TOKEN);
  });

  it("parks a repo with no sandbox or test command in nightcrawler.yml", async () => {
    const r = rig();
    const bare = ConfigSchema.parse({ workspaces: [{ ...config.workspaces[0], repos: [{ name: "pet", github: "o/r" }] }] });
    const journal = await SqliteOmegaDurableTaskJournalStore.open(r.paths.journal);
    const outcome = await runLiveCase(r.payload, { paths: r.paths, config: bare, journal, log: new NightLog(r.paths, WS), adapters: r.adapters(), env });
    journal.close();
    expect(outcome.error).toMatch(/no sandbox or commands for pet/);
  });

  it("the real adapter set reads its options from the environment", () => {
    const a = realAdapters({ NC_SONAR_MCP_IMAGE: "sonarsource/sonarqube-mcp:1.2.3" });
    expect(a.sonarMcpImage).toBe("sonarsource/sonarqube-mcp:1.2.3");
    expect(a.remoteUrl("o/r")).toBe("https://github.com/o/r.git");
  });
});
