import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { findTirionRuntime, type TirionRuntime } from "../src/config/tirion-runtime.js";
import { TIRION_STDERR_LINES } from "../src/constants.js";
import { toolRows } from "../src/live/doctor.js";
import { realAdapters } from "../src/live/live-case.js";
import { maskedTail } from "../src/tools/masked-tail.js";
import { runTirion, tirionFailure, type FixerRunOptions } from "../src/tools/tirion.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-tirion.mjs", import.meta.url));
const GITHUB_TOKEN = "github_pat_MUSTNOTREACHTIRION0123456789";
const HOST = {
  HOME: "/Users/n", USER: "n", TMPDIR: "/tmp/n", LANG: "en_US.UTF-8", PATH: "/evil/relative:/opt/claude/bin:relative/bin:/usr/bin",
  NC_A_GITHUB_TOKEN: GITHUB_TOKEN, GITHUB_TOKEN, AWS_SECRET_ACCESS_KEY: "aws", NC_B_MODEL_KEY: "other-workspace",
};
const FIXED = ["/Users/n/.local/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
const only = (...present: string[]) => (p: string) => present.includes(p);
const names = ["NC_TEST_MODEL_KEY", "SONARQUBE_TOKEN", "NC_TEST_GITHUB_TOKEN", "GITHUB_TOKEN"];
const before = Object.fromEntries(names.map((n) => [n, process.env[n]]));

beforeAll(() => {
  process.env["OMEGA_HOME"] ??= mkdtempSync(path.join(tmpdir(), "nc-omega-home-"));
});
afterEach(() => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

describe("the environment Tirion runs with", () => {
  it("is exactly the non-secret allowlist, with PATH from fixed folders plus where claude and tirion are", () => {
    const runtime = findTirionRuntime(HOST, only("/opt/claude/bin/claude", "/Users/n/.local/bin/tirion"));
    expect(runtime).toEqual({
      command: "/Users/n/.local/bin/tirion", claude: "/opt/claude/bin/claude",
      env: { HOME: "/Users/n", USER: "n", TMPDIR: "/tmp/n", LANG: "en_US.UTF-8", PATH: [...FIXED, "/opt/claude/bin"].join(":") },
    });
  });

  it("prefers the fixed folders over PATH, ignores relative PATH entries, and leaves out what is not set", () => {
    const both = findTirionRuntime(HOST, only("/opt/claude/bin/tirion", "/usr/local/bin/tirion", "relative/bin/claude"));
    expect(both.command).toBe("/usr/local/bin/tirion");
    expect(both.claude).toBeUndefined();
    expect(findTirionRuntime({ HOME: "/Users/n" }, only()).env).toEqual({ HOME: "/Users/n", PATH: FIXED.join(":") });
    expect(findTirionRuntime({ HOME: "/Users/n" }, only()).command).toBe("tirion");
  });
});

function setup(over: Partial<FixerRunOptions> = {}): FixerRunOptions {
  const caseDir = mkdtempSync(path.join(tmpdir(), "nc-env-case-"));
  const runtime: TirionRuntime = { command: "tirion", env: { HOME: homeDir(), USER: "n", TMPDIR: tmpdir(), LANG: "C", PATH: "/usr/bin:/bin" } };
  return {
    worktree: mkdtempSync(path.join(tmpdir(), "nc-env-wt-")), caseDir, sessionsFile: path.join(caseDir, "sessions.json"), task: "t",
    secretEnv: ["NC_TEST_MODEL_KEY", "SONARQUBE_TOKEN"], runtime, command: process.execPath, ...over,
  };
}

const homeDir = (): string => process.env["HOME"] ?? tmpdir();
const script = (code: string): Partial<FixerRunOptions> => ({ commandPrefix: ["-e", code, "--"] });

describe("runTirion", () => {
  it("passes the allowlist plus secretEnv and nothing else of ours, never a GitHub token", async () => {
    process.env["NC_TEST_MODEL_KEY"] = "model-key-value";
    process.env["SONARQUBE_TOKEN"] = "read-only-sonar";
    process.env["NC_TEST_GITHUB_TOKEN"] = GITHUB_TOKEN;
    process.env["GITHUB_TOKEN"] = GITHUB_TOKEN;
    const dump = "require('fs').writeFileSync(process.argv[process.argv.indexOf('--result-file') + 1] + '.env', JSON.stringify(process.env)); process.exit(3)";
    const options = setup(script(dump));
    await expect(runTirion(options)).rejects.toThrow(/exit 3/);
    const env = JSON.parse(readFileSync(path.join(options.caseDir, "tirion-result-1.json.env"), "utf8")) as Record<string, string>;
    // Set by Omega (temp folder aliases, its process-group and subagent ids) or by macOS itself, not taken from our environment.
    const addedByHost = (name: string): boolean => ["TMP", "TEMP", "__CF_USER_TEXT_ENCODING"].includes(name) || name.startsWith("_OMEGA_") || name.startsWith("OMEGA_SUBAGENT_");
    expect(Object.keys(env).filter((n) => !addedByHost(n)).sort((a, b) => a.localeCompare(b)))
      .toEqual(["HOME", "LANG", "NC_TEST_MODEL_KEY", "PATH", "SONARQUBE_TOKEN", "TMPDIR", "USER"]);
    expect(env).toMatchObject({ ...options.runtime?.env, NC_TEST_MODEL_KEY: "model-key-value", SONARQUBE_TOKEN: "read-only-sonar" });
    expect(Object.values(env).join("\n")).not.toContain(GITHUB_TOKEN);
  });

  it("by default leaves confinement to Tirion's own sandbox, so Tirion can write its result outside the worktree", async () => {
    const options = setup({ commandPrefix: [FAKE], secretEnv: [] });
    writeFileSync(path.join(options.worktree, "Owner.java"), "class Owner {\n");
    const run = await runTirion(options);
    expect(run).toMatchObject({ exitCode: 0, result: { exit_classification: "success" } });
    expect(readFileSync(path.join(options.caseDir, "fake-tirion-calls.jsonl"), "utf8")).toContain('"--shell-sandbox","required","--allow-network=deny"');
  });

  it("refuses to run at all when a GitHub token is named as one of its secrets", async () => {
    for (const name of ["NC_TEST_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"]) {
      await expect(runTirion(setup({ secretEnv: [name], commandPrefix: [FAKE] }))).rejects.toThrow(`Tirion must never get ${name}`);
    }
  });

  it("a non-zero exit's error ends with the last stderr lines, tokens masked", async () => {
    process.env["NC_TEST_MODEL_KEY"] = "plain-looking-model-key";
    const lines = [
      ...Array.from({ length: 30 }, (_, i) => `noise ${i + 1}.`), `auth ${GITHUB_TOKEN}`, "key plain-looking-model-key", "error: could not resolve a durable tirion home; set TIRION_HOME",
    ];
    const error = (await runTirion(setup(script(`console.error(${JSON.stringify(lines.join("\n"))}); process.exit(1)`))).catch((e: unknown) => e)) as Error;
    expect(error.message).toMatch(/^Tirion wrote no result JSON \(session failed, exit 1\)/);
    expect(error.message).toContain("error: could not resolve a durable tirion home; set TIRION_HOME");
    expect(error.message).toContain("auth [redacted]\nkey [redacted]");
    expect(error.message).not.toContain("noise 13.");
    expect(error.message).toContain("noise 14.");
  });

  it("keeps the stderr tail when Tirion did write a result but failed", async () => {
    const result = { final_text: "", outcome: { status: "failed" }, exit_classification: "permission_fail", session_id: "s", stderr_tail: "forged" };
    const code = `require('fs').writeFileSync(process.argv[process.argv.indexOf('--result-file') + 1], ${JSON.stringify(JSON.stringify(result))}); console.error('permission: shell denied'); process.exit(1)`;
    const run = await runTirion(setup(script(code)));
    expect(run.exitCode).toBe(1);
    expect(tirionFailure(run.result)).toBe("Tirion ended with permission_fail. Its last error output:\npermission: shell denied");
  });
});

describe("the masked stderr tail", () => {
  it("masks token shapes, labelled secrets and known values, and keeps ordinary words and commit SHAs", () => {
    const sha = "a4a22c531d82261ea20866b17783dc1467c88694";
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl";
    const text = [`sk-ant-api03-${"a".repeat(30)}`, `squ_${"b".repeat(40)}`, `AIza${"c".repeat(35)}`, jwt, "api_key=hunter2hunter2", "password: s3cretpass", "value known-secret-1", `commit ${sha}`, "token budget reached"].join("\n");
    expect(maskedTail(text, ["known-secret-1"]).split("\n")).toEqual([
      "[redacted]", "[redacted]", "[redacted]", "[redacted]", "api_key=[redacted]", "password: [redacted]", "value [redacted]", `commit ${sha}`, "token budget reached",
    ]);
  });

  it("is capped in lines and characters, and stays fast on a hostile line", () => {
    expect(maskedTail(Array.from({ length: 90 }, (_, i) => `l${i}`).join("\n"), []).split("\n")).toHaveLength(TIRION_STDERR_LINES);
    const started = Date.now();
    expect(maskedTail(`token${"=".repeat(200_000)}${"eyJ.".repeat(50_000)}`, []).length).toBeLessThanOrEqual(1_500);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("doctor's tirion headless row", () => {
  const runtime = findTirionRuntime(HOST, only("/Users/n/.local/bin/tirion", "/Users/n/.local/bin/claude"));

  it("runs tirion --version by its absolute path with the Fixer's own environment", async () => {
    const seen: unknown[] = [];
    const run = async (command: string, args: readonly string[], env?: Readonly<Record<string, string>>) => {
      seen.push([command, args, env]);
      return true;
    };
    const rows = await toolRows(run, { path: "/usr/bin/docker" }, runtime);
    expect(seen).toContainEqual(["/Users/n/.local/bin/tirion", ["--version"], runtime.env]);
    expect(rows.find((r) => r.check === "tirion headless")).toMatchObject({ status: "ok" });
  });

  it("fails on its own when tirion works in our shell but not with the allowlisted environment", async () => {
    const rows = await toolRows(async (_c, _a, env) => env === undefined, { path: "/usr/bin/docker" }, runtime);
    expect(rows.find((r) => r.check === "tirion")?.status).toBe("ok");
    expect(rows.find((r) => r.check === "tirion headless")).toMatchObject({ status: "fail", detail: expect.stringContaining("Fixer's environment") });
  });

  it("the real runner replaces the environment instead of adding to it", async () => {
    process.env["NC_TEST_GITHUB_TOKEN"] = GITHUB_TOKEN;
    const { run } = realAdapters({});
    const check = "process.exit(process.env.NC_TEST_GITHUB_TOKEN === undefined && process.env.USER === 'n' ? 0 : 1)";
    expect(await run(process.execPath, ["-e", check], { USER: "n" })).toBe(true);
    expect(await run(process.execPath, ["-e", check])).toBe(false);
  });
});
