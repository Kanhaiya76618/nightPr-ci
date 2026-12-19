import {
  composePreActionAuthorizers,
  createDefaultDenyPreActionAuthorizer,
  type JsonValue,
  type OmegaAuditLogStore,
  type OmegaPreActionAuthorizationInput,
  type OmegaPreActionAuthorizer,
  type OmegaPreActionDecision,
} from "@future-agi/omega-core";
import { recordGuardDecision } from "./audit.js";
import { checkForbiddenPath, checkUntrustedWrite, type GuardPolicy, type Violation } from "./rules.js";

export interface GuardAuthorizerOptions {
  readonly workspaceId: string;
  /** Tools this run may call. Everything else is denied by default. */
  readonly allowedTools: readonly string[];
  readonly policy: GuardPolicy;
  readonly audit: OmegaAuditLogStore;
  /** True once Screen flagged the case's text for prompt injection. */
  readonly isUntrusted: () => boolean;
}

/** Argument names that carry a repo path. */
const PATH_ARG = /^(path|paths|file|files|filePath|filePaths)$/;

/**
 * The guard in front of every tool call: Omega's default-deny authorizer (only `allowedTools`) composed with
 * our rules (workspace scope, forbidden paths, no write tools on untrusted text). Every allow and deny goes
 * to the workspace's audit ledger. A rule that crashes denies instead of aborting the run.
 */
export function createGuardAuthorizer(options: GuardAuthorizerOptions): OmegaPreActionAuthorizer {
  if (options.allowedTools.length === 0) {
    throw new Error("the guard needs at least one allowed tool");
  }
  const allowed = new Set(options.allowedTools);
  const composed = composePreActionAuthorizers(
    createDefaultDenyPreActionAuthorizer({ allow: (input) => allowed.has(input.toolName) }),
    { authorize: (input) => ruleDecision(options, input) },
  );
  return {
    authorize: async (input) => {
      const decision = await safely(() => composed.authorize(input));
      await recordGuardDecision(options.audit, {
        workspaceId: options.workspaceId,
        principal: principalOf(input),
        action: "tool_call",
        resource: `tool:${input.toolName}`,
        violation: decision.allowed ? undefined : violationOf(decision),
      });
      return decision;
    },
  };
}

function ruleDecision(options: GuardAuthorizerOptions, input: OmegaPreActionAuthorizationInput): OmegaPreActionDecision {
  const violation = firstViolation(options, input);
  return violation === undefined ? { allowed: true } : { allowed: false, reason: `${violation.rule}: ${violation.detail}` };
}

function firstViolation(options: GuardAuthorizerOptions, input: OmegaPreActionAuthorizationInput): Violation | undefined {
  const callerWorkspace = input.context.workspaceId;
  if (callerWorkspace !== undefined && callerWorkspace !== options.workspaceId) {
    return { rule: "workspace_scope", detail: `call for workspace ${callerWorkspace} in ${options.workspaceId}'s run` };
  }
  const untrusted = checkUntrustedWrite(options.isUntrusted(), input.tool?.mutating === true);
  if (untrusted !== undefined) {
    return untrusted;
  }
  for (const filePath of pathArguments(input.arguments)) {
    const forbidden = checkForbiddenPath(filePath, options.policy);
    if (forbidden !== undefined) {
      return forbidden;
    }
  }
  return undefined;
}

function pathArguments(args: Readonly<Record<string, JsonValue>>): string[] {
  return Object.entries(args)
    .filter(([key]) => PATH_ARG.test(key))
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
    .filter((value): value is string => typeof value === "string");
}

async function safely(run: () => OmegaPreActionDecision | Promise<OmegaPreActionDecision>): Promise<OmegaPreActionDecision> {
  try {
    return await run();
  } catch (error) {
    return { allowed: false, reason: `guard error: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function principalOf(input: OmegaPreActionAuthorizationInput): string {
  const agent = (input.context as { agent?: { id?: unknown } } | undefined)?.agent;
  return typeof agent?.id === "string" ? agent.id : "workflow";
}

function violationOf(decision: OmegaPreActionDecision): Violation {
  const reason = decision.reason ?? "denied";
  const rule = reason.split(":")[0] ?? "";
  const known: readonly string[] = ["forbidden_path", "workspace_scope", "untrusted_text"];
  return known.includes(rule)
    ? { rule: rule as Violation["rule"], detail: reason }
    : { rule: "tool_not_allowed", detail: reason };
}
