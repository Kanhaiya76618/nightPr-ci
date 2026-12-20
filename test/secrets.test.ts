import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { assertSecrets, checkSecrets, loadDotenv, parseDotenv, requiredSecrets, secretValues } from "../src/config/secrets.js";
import { registerSecretValues, scrub } from "../src/log/night-log.js";
import { ConfigSchema } from "../src/schemas/config.js";

const config = ConfigSchema.parse({
  workspaces: [
    { id: "team-a", secrets: { githubToken: "NC_A_GITHUB_TOKEN", modelKey: "NC_A_MODEL_KEY" },
      deliver: { report: ["discord", "markdown"], discordWebhook: "NC_A_DISCORD" } },
    { id: "team-b", secrets: { githubToken: "NC_B_GITHUB_TOKEN" } },
  ],
});

const full = {
  NC_A_GITHUB_TOKEN: "github_pat_aaaaaaaaaaaaaaaaaaaaaa", NC_A_MODEL_KEY: "sk-model-secret-value",
  NC_A_DISCORD: "https://discord.invalid/hook", NC_B_GITHUB_TOKEN: "github_pat_bbbbbbbbbbbbbbbbbbbbbb",
};

describe("parseDotenv (our own small parser)", () => {
  it("reads KEY=VALUE lines, quotes, export prefixes and comments", () => {
    const text = [
      "# comment", "", "A=1", "export B=two words", "C=\"quoted # not a comment\"", "D='single'", "E=\"line\\nbreak\"",
      "F=value # trailing comment", "G=", "  H = spaced  ",
    ].join("\n");
    expect(parseDotenv(text)).toEqual({
      values: { A: "1", B: "two words", C: "quoted # not a comment", D: "single", E: "line\nbreak", F: "value", G: "", H: "spaced" },
      badLines: [],
    });
  });

  it("reports bad lines by number, never by content", () => {
    expect(parseDotenv("OK=1\nnot a line\n1BAD=x\nX=\"unterminated").badLines).toEqual([2, 3, 4]);
  });

  it("handles a long hostile line quickly", () => {
    const start = performance.now();
    parseDotenv(`K=${"\"".repeat(50_000)}`);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it("loads a .env once without overriding variables already set", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "nc-env-")), ".env");
    writeFileSync(file, "NC_A_MODEL_KEY=from-file\nNC_NEW=new\n");
    const env: Record<string, string | undefined> = { NC_A_MODEL_KEY: "from-env" };
    expect(loadDotenv(file, env)).toEqual({ loaded: ["NC_NEW"], badLines: [] });
    expect(env).toEqual({ NC_A_MODEL_KEY: "from-env", NC_NEW: "new" });
    expect(loadDotenv(path.join(tmpdir(), "no-such-nc.env"), env)).toEqual({ loaded: [], badLines: [] });
  });
});

describe("secrets from nightcrawler.yml", () => {
  it("lists every env name the config names, with its workspace", () => {
    expect(requiredSecrets(config).map((s) => `${s.workspaceId}:${s.key}:${s.name}`)).toEqual([
      "team-a:githubToken:NC_A_GITHUB_TOKEN", "team-a:modelKey:NC_A_MODEL_KEY", "team-a:discordWebhook:NC_A_DISCORD",
      "team-b:githubToken:NC_B_GITHUB_TOKEN",
    ]);
  });

  it("passes when every secret is set", () => {
    expect(checkSecrets(config, full)).toEqual([]);
    expect(() => assertSecrets(config, full)).not.toThrow();
  });

  it("names each missing variable in a plain message, never a value", () => {
    const env = { ...full, NC_A_MODEL_KEY: undefined, NC_B_GITHUB_TOKEN: "  " };
    expect(checkSecrets(config, env)).toEqual([
      "missing environment variable NC_A_MODEL_KEY (workspace team-a, secret modelKey); set it in .env or the environment",
      "missing environment variable NC_B_GITHUB_TOKEN (workspace team-b, secret githubToken); set it in .env or the environment",
    ]);
    const error = (() => { try { assertSecrets(config, env); return undefined; } catch (e) { return e as Error; } })();
    expect(error?.message).toMatch(/^nightcrawler start --live needs 2 secret\(s\):\n/);
    expect(error?.message).not.toContain("github_pat_");
  });

  it("refuses a classic GitHub token without printing it", () => {
    const problems = checkSecrets(config, { ...full, NC_B_GITHUB_TOKEN: "ghp_classicclassicclassicclassic00" });
    expect(problems).toEqual(["NC_B_GITHUB_TOKEN (workspace team-b) holds a classic GitHub token; use a fine-grained token limited to the target repo"]);
    expect(problems.join("")).not.toContain("ghp_classic");
  });

  it("gives the values to scrub from logs, and the log writer scrubs them", () => {
    expect(secretValues(config, full).sort((a, b) => a.localeCompare(b))).toEqual(Object.values(full).sort((a, b) => a.localeCompare(b)));
    registerSecretValues(secretValues(config, full));
    expect(scrub("key sk-model-secret-value used")).toBe("key [redacted] used");
    registerSecretValues([]);
  });
});
