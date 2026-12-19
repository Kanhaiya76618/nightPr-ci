import { checkExfiltration, checkImposter, checkPromptInjection, checkSecrets, checkTripwires } from "./checks.js";
import { checkDependencies } from "./dependencies.js";
import { checkIdentity } from "./identity.js";
import type { CheckId, ScreenInput, SentinelContext, SentinelFinding, SentinelPorts } from "./types.js";
import { worstVerdict, type Verdict } from "./verdict.js";

export type CheckRunner = (input: ScreenInput, ctx: SentinelContext, ports: SentinelPorts) => Promise<SentinelFinding[]>;

/** Every check, in the order Screen runs them (each one is its own journaled activity). */
export const CHECK_RUNNERS: Readonly<Record<CheckId, CheckRunner>> = {
  identity: async (input, ctx) => checkIdentity(input, ctx),
  imposter_commit: (input, _ctx, ports) => checkImposter(input, ports),
  tripwire: async (input) => checkTripwires(input),
  exfiltration: async (input) => checkExfiltration(input),
  secret_added: (input, _ctx, ports) => checkSecrets(input, ports),
  dependency: (input, ctx, ports) => checkDependencies(input, ctx, ports),
  prompt_injection: async (input) => checkPromptInjection(input),
};

export const SENTINEL_CHECKS = Object.keys(CHECK_RUNNERS) as CheckId[];

export interface ScreenResult {
  readonly verdict: Verdict;
  readonly findings: readonly SentinelFinding[];
  /** Model steps of this case get no write tools. */
  readonly untrustedText: boolean;
}

export function screenResult(findings: readonly SentinelFinding[]): ScreenResult {
  return { verdict: worstVerdict(findings), findings, untrustedText: findings.some((f) => f.untrustedText === true) };
}

/** Run every check and decide. Deterministic code: no model decides a verdict. */
export async function runSentinel(input: ScreenInput, ctx: SentinelContext, ports: SentinelPorts): Promise<ScreenResult> {
  const findings: SentinelFinding[] = [];
  for (const id of SENTINEL_CHECKS) {
    findings.push(...(await CHECK_RUNNERS[id](input, ctx, ports)));
  }
  return screenResult(findings);
}
