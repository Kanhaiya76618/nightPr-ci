import { describe, expect, it } from "vitest";
import { doctorTable, runDoctor, type DoctorDeps } from "../src/live/doctor.js";
import { ConfigSchema } from "../src/schemas/config.js";
import { FakeGithub } from "./fake-github.js";

const TOKEN = "github_pat_DOCTORTOKEN0123456789abcdefgh";
const config = ConfigSchema.parse({ workspaces: [{
  id: "team-a", secrets: { githubToken: "NC_A_GITHUB_TOKEN", sonarToken: "NC_A_SONAR_TOKEN" },
  repos: [{ name: "pet", github: "o/r", sonar: { organization: "org", projectKey: "o_r", gate: "required" } }],
}] });
const env = { NC_A_GITHUB_TOKEN: TOKEN, NC_A_SONAR_TOKEN: "sonar-token-value-123" };

function deps(over: Partial<DoctorDeps> & { fake?: FakeGithub; sonarValid?: boolean; osvUp?: boolean } = {}): DoctorDeps {
  const fake = over.fake ?? new FakeGithub();
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "sonarcloud.io") {
      return Response.json({ valid: over.sonarValid ?? true });
    }
    if (url.hostname === "api.osv.dev") {
      return over.osvUp === false ? new Response("down", { status: 503 }) : Response.json({ results: [] });
    }
    return fake.fetch(input, init);
  }) as unknown as typeof fetch;
  return { config, env, run: async () => true, fetchImpl, docker: { path: "/usr/local/bin/docker" }, ...over };
}

const statusOf = (rows: Awaited<ReturnType<typeof runDoctor>>, check: string) => rows.find((r) => r.check === check)?.status;

describe("nightcrawler doctor", () => {
  it("passes every check when the tools run, the secrets are set and the token is narrow", async () => {
    const rows = await runDoctor(deps());
    expect(rows.filter((r) => r.status !== "ok")).toEqual([]);
    expect(rows.map((r) => r.check)).toEqual([
      "docker", "tirion", "git", "gitleaks", "tirion headless", "secrets", "osv", "github team-a/pet", "sonar team-a/pet",
    ]);
  });

  it("fails a tool that isn't running or on PATH", async () => {
    const rows = await runDoctor(deps({ run: async (cmd) => cmd !== "/usr/local/bin/docker" && cmd !== "tirion" }));
    expect(statusOf(rows, "docker")).toBe("fail");
    expect(statusOf(rows, "tirion")).toBe("fail");
    expect(statusOf(rows, "git")).toBe("ok");
  });

  it("names a missing secret, never a value", async () => {
    const rows = await runDoctor(deps({ env: { NC_A_SONAR_TOKEN: "sonar-token-value-123" } }));
    expect(rows.find((r) => r.check === "secrets")).toMatchObject({ status: "fail", detail: expect.stringContaining("NC_A_GITHUB_TOKEN") });
    expect(rows.find((r) => r.check === "github team-a/pet")).toMatchObject({ status: "fail", detail: "NC_A_GITHUB_TOKEN is not set" });
    expect(doctorTable(rows)).not.toContain("sonar-token-value");
  });

  it("judges a fine-grained token by its own Administration access, not the owner's role", async () => {
    const ownerRole = new FakeGithub();
    ownerRole.admin = true;
    expect((await runDoctor(deps({ fake: ownerRole }))).find((r) => r.check === "github team-a/pet")).toMatchObject({ status: "ok" });
    const tokenAdmin = new FakeGithub();
    tokenAdmin.tokenAdministration = true;
    expect((await runDoctor(deps({ fake: tokenAdmin }))).find((r) => r.check === "github team-a/pet"))
      .toMatchObject({ status: "fail", detail: expect.stringContaining("Administration") });
  });

  it("fails a token that can't read Actions or Commit statuses, naming each missing permission; never asks for Checks", async () => {
    const fake = new FakeGithub();
    fake.denied.add("actions");
    const row = async () => (await runDoctor(deps({ fake }))).find((r) => r.check === "github team-a/pet");
    expect(await row()).toMatchObject({ status: "fail", detail: "NC_A_GITHUB_TOKEN cannot read CI on o/r; give it Actions: read" });
    fake.denied.add("statuses");
    expect(await row()).toMatchObject({ status: "fail", detail: "NC_A_GITHUB_TOKEN cannot read CI on o/r; give it Actions: read, Commit statuses: read" });
    fake.denied.clear();
    expect(await row()).toMatchObject({ status: "ok", detail: expect.stringContaining("Actions and Commit statuses") });
    fake.failures = [{ method: "GET", pathStartsWith: "/repos/o/r/actions/runs", status: 503, times: 1 }];
    expect(await row()).toMatchObject({ status: "fail", detail: "GitHub answered HTTP 503 reading CI on o/r; try again" });
    expect(fake.requests.some((r) => r.path.includes("check-runs"))).toBe(false);
  });

  it("refuses a classic token with admin rights or the workflow scope", async () => {
    const classic = { ...env, NC_A_GITHUB_TOKEN: "ghp_classicclassicclassicclassic00" };
    const admin = new FakeGithub();
    admin.admin = true;
    expect((await runDoctor(deps({ fake: admin, env: classic }))).find((r) => r.check === "github team-a/pet")).toMatchObject({ status: "fail", detail: expect.stringContaining("admin") });
    const workflow = new FakeGithub();
    workflow.scopes = "repo, workflow";
    expect((await runDoctor(deps({ fake: workflow, env: classic }))).find((r) => r.check === "github team-a/pet")).toMatchObject({ status: "fail", detail: expect.stringContaining("workflow") });
  });

  it("fails a token that can't read the target, an invalid Sonar token and an unreachable OSV", async () => {
    const rows = await runDoctor(deps({ fake: new FakeGithub("other/repo"), sonarValid: false, osvUp: false }));
    expect(statusOf(rows, "github team-a/pet")).toBe("fail");
    expect(statusOf(rows, "sonar team-a/pet")).toBe("fail");
    expect(statusOf(rows, "osv")).toBe("fail");
  });

  it("prints a table with one row per check and no token", async () => {
    const table = doctorTable(await runDoctor(deps()));
    expect(table.split("\n")[0]).toMatch(/^check\s+status\s+detail$/);
    expect(table).toContain("github team-a/pet");
    expect(table).not.toContain(TOKEN);
  });
});
