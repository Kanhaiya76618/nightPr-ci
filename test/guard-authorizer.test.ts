import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { OmegaPreActionAuthorizationInput } from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import { openAuditLedger, recordGuardDecision } from "../src/guard/audit.js";
import { createGuardAuthorizer } from "../src/guard/authorizer.js";
import { DEFAULT_FORBIDDEN_PATHS } from "../src/guard/rules.js";
import { Paths } from "../src/paths.js";

const policy = { maxDiffLines: 200, forbiddenPaths: DEFAULT_FORBIDDEN_PATHS, testPaths: ["src/test/**"] };

function call(toolName: string, args: Record<string, string> = {}, over: Partial<{ workspaceId: string; mutating: boolean; agent: string }> = {}) {
  return {
    toolName,
    toolCallId: `call-${toolName}`,
    arguments: args,
    context: { workspaceId: over.workspaceId ?? "team-a", agent: { id: over.agent ?? "detective" } },
    tool: { name: toolName, description: "", inputSchema: {}, mutating: over.mutating ?? false, execute: () => null },
  } as unknown as OmegaPreActionAuthorizationInput;
}

const savedKey = process.env["NC_AUDIT_HMAC_KEY"];
afterEach(() => {
  if (savedKey === undefined) {
    delete process.env["NC_AUDIT_HMAC_KEY"];
  } else {
    process.env["NC_AUDIT_HMAC_KEY"] = savedKey;
  }
});

async function setup(untrusted = false) {
  const paths = new Paths(mkdtempSync(path.join(tmpdir(), "nc-guard-")));
  const audit = openAuditLedger(paths, "team-a");
  const guard = createGuardAuthorizer({
    workspaceId: "team-a",
    allowedTools: ["nc_read_file", "nc_write_note"],
    policy,
    audit,
    isUntrusted: () => untrusted,
  });
  return { paths, audit, guard };
}

describe("guard authorizer (deny by default, every decision audited)", () => {
  it("denies a tool that is not on the allow list", async () => {
    const { guard, audit } = await setup();
    const decision = await guard.authorize(call("shell_exec"));
    expect(decision.allowed).toBe(false);
    const [entry] = await audit.list();
    expect(entry?.authorization).toMatchObject({ decision: "deny", principalId: "detective", resource: "tool:shell_exec" });
  });

  it("allows a listed tool with safe arguments and audits the allow", async () => {
    const { guard, audit } = await setup();
    expect((await guard.authorize(call("nc_read_file", { path: "src/main/java/Owner.java" }))).allowed).toBe(true);
    expect((await audit.list())[0]?.authorization.decision).toBe("allow");
  });

  it("denies a forbidden path in any path-like argument, naming the rule", async () => {
    const { guard, audit } = await setup();
    const decision = await guard.authorize(call("nc_read_file", { path: "config/.env" }));
    expect(decision).toMatchObject({ allowed: false });
    expect(decision.reason).toMatch(/forbidden_path/);
    expect((await audit.list())[0]?.authorization.metadata).toMatchObject({ rule: "forbidden_path", workspaceId: "team-a" });
  });

  it("denies a call made for another workspace", async () => {
    const { guard } = await setup();
    const decision = await guard.authorize(call("nc_read_file", { path: "a.java" }, { workspaceId: "team-b" }));
    expect(decision.reason).toMatch(/workspace_scope/);
  });

  it("denies write tools when the case text was flagged for prompt injection", async () => {
    const { guard } = await setup(true);
    expect((await guard.authorize(call("nc_write_note", {}, { mutating: true }))).reason).toMatch(/untrusted_text/);
    expect((await guard.authorize(call("nc_read_file", { path: "a.java" }))).allowed).toBe(true);
  });

  it("denies instead of throwing when a rule crashes", async () => {
    const { guard } = await setup();
    const broken = { ...call("nc_read_file"), arguments: null } as unknown as OmegaPreActionAuthorizationInput;
    const decision = await guard.authorize(broken);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/guard error/);
  });

  it("writes an HMAC-chained ledger per workspace that verifies", async () => {
    const { guard, audit, paths } = await setup();
    await guard.authorize(call("nc_read_file", { path: "a.java" }));
    await guard.authorize(call("rm"));
    await recordGuardDecision(audit, { workspaceId: "team-a", principal: "Fixer", action: "diff_recheck", resource: "case:abc", violation: undefined });
    const entries = await audit.list();
    expect(entries.map((e) => e.alg)).toEqual(["hmac-sha256", "hmac-sha256", "hmac-sha256"]);
    expect(await audit.verifyChain?.()).toMatchObject({ ok: true, length: 3 });
    expect(paths.audit("team-a")).toMatch(/state\/audit\/team-a\.ledger$/);
    // The generated key is private to the owner.
    expect(statSync(paths.auditKey).mode & 0o077).toBe(0);
  });

  it("takes the HMAC key from NC_AUDIT_HMAC_KEY when set, and never writes it to the ledger", async () => {
    process.env["NC_AUDIT_HMAC_KEY"] = Buffer.alloc(32, 7).toString("base64");
    const { guard, paths } = await setup();
    await guard.authorize(call("nc_read_file", { path: "a.java" }));
    expect(readFileSync(paths.audit("team-a"), "utf8")).not.toContain(process.env["NC_AUDIT_HMAC_KEY"]);
  });

  it("refuses an empty allow list (composePreActionAuthorizers() alone allows everything)", async () => {
    const { audit } = await setup();
    expect(() => createGuardAuthorizer({ workspaceId: "team-a", allowedTools: [], policy, audit, isUntrusted: () => false })).toThrow(
      /at least one allowed tool/,
    );
  });
});
