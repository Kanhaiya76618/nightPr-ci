import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FileOmegaAuditLogStore, authorizeOmegaOperation, type OmegaAuditLogStore } from "@future-agi/omega-core";
import type { Paths } from "../paths.js";
import type { Violation } from "./rules.js";

/** Bytes in the audit HMAC key. */
const AUDIT_KEY_BYTES = 32;

/**
 * The workspace's audit ledger: Omega's HMAC-chained `FileOmegaAuditLogStore` at `state/audit/<ws>.ledger`
 * (`omega audit` can verify it). The key comes from `NC_AUDIT_HMAC_KEY` (base64), or from a key file that is
 * created once with mode 0600. The key is never logged.
 */
export function openAuditLedger(paths: Paths, workspaceId: string): OmegaAuditLogStore {
  return new FileOmegaAuditLogStore(paths.audit(workspaceId), auditKey(paths));
}

function auditKey(paths: Paths): Buffer {
  const fromEnv = process.env["NC_AUDIT_HMAC_KEY"];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    const key = Buffer.from(fromEnv, "base64");
    if (key.length < AUDIT_KEY_BYTES) {
      throw new Error(`NC_AUDIT_HMAC_KEY must be at least ${AUDIT_KEY_BYTES} bytes, base64-encoded`);
    }
    return key;
  }
  if (!existsSync(paths.auditKey)) {
    mkdirSync(path.dirname(paths.auditKey), { recursive: true, mode: 0o700 });
    writeFileSync(paths.auditKey, randomBytes(AUDIT_KEY_BYTES).toString("base64"), { mode: 0o600, flag: "wx" });
  }
  return Buffer.from(readFileSync(paths.auditKey, "utf8").trim(), "base64");
}

export interface GuardDecision {
  readonly workspaceId: string;
  /** The agent (or crew member) that asked. */
  readonly principal: string;
  readonly action: string;
  readonly resource: string;
  /** The refusal, or undefined for an allow. */
  readonly violation: Violation | undefined;
  readonly detail?: string;
}

/** Write one allow or deny to the ledger. The rule and its detail go into the entry's metadata. */
export async function recordGuardDecision(audit: OmegaAuditLogStore, decision: GuardDecision): Promise<void> {
  const allowed = decision.violation === undefined;
  const authorization = authorizeOmegaOperation(
    { id: decision.principal, roles: [] },
    { action: decision.action, resource: decision.resource, resourceId: decision.workspaceId },
    { roles: [], defaultDecision: allowed ? "allow" : "deny" },
    {
      metadata: {
        workspaceId: decision.workspaceId,
        rule: decision.violation?.rule ?? "allowed",
        detail: decision.violation?.detail ?? decision.detail ?? "",
        ...(decision.violation?.path === undefined ? {} : { path: decision.violation.path }),
      },
    },
  );
  await audit.record(authorization);
}

/** Record a non-tool guard check (diff re-check, screen-first) and return whether it passed. */
export async function guardCheck(audit: OmegaAuditLogStore, decision: GuardDecision): Promise<boolean> {
  await recordGuardDecision(audit, decision);
  return decision.violation === undefined;
}
