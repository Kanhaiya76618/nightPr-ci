import type { OmegaAuditLogStore, OmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import type { GuardPolicy } from "../guard/rules.js";
import type { ProbeResult } from "../investigate/bisect.js";
import type { NightLog } from "../log/night-log.js";
import type { ReplayFixture } from "../replay/fixture.js";
import type { BisectCommit, CasePayload, ChangeSet, StageName, TestRun, TirionResult } from "../schemas/case.js";
import type { ScreenInput, SentinelContext, SentinelPorts } from "../sentinel/types.js";
import type { GithubPort } from "../tools/github-port.js";

/**
 * The outside world a case touches, behind ports: replay mode answers from `replays/`, live mode uses Docker,
 * Tirion, git and GitHub. Stages never call those directly.
 */
export interface CasePorts {
  readonly screenInput: ScreenInput;
  readonly sentinelContext: SentinelContext;
  readonly sentinel: SentinelPorts;
  /** Build + tests, run `n` (1-based), in the no-network sandbox. */
  readonly runTests: (n: number) => Promise<TestRun>;
  readonly failingOutput: string;
  /** Commits since the last green one, if known (Night Bisect). */
  readonly bisect?: { readonly commits: readonly BisectCommit[]; readonly maxProbes: number };
  readonly probe: (sha: string) => Promise<ProbeResult>;
  /** Tirion in the case worktree, then the ChangeSet read from git. */
  readonly runFixer: (task: string) => Promise<TirionResult>;
  readonly readChangeSet: () => Promise<ChangeSet>;
}

/** Per-run flags set by Screen and read by the guard (rebuilt from the checkpoint on resume). */
export interface CaseFlags {
  untrustedText: boolean;
}

/** Everything a stage needs for one case. Rebuilt on every run, so nothing here survives a crash. */
export interface CaseContext {
  readonly payload: CasePayload;
  readonly journal: OmegaDurableTaskJournalStore;
  readonly github: GithubPort;
  readonly log: NightLog;
  readonly fixture: ReplayFixture;
  readonly ports: CasePorts;
  readonly audit: OmegaAuditLogStore;
  readonly policy: GuardPolicy;
  readonly flags: CaseFlags;
  /** True when this run continues a checkpoint written before a crash or stop. */
  readonly resumed: boolean;
}

/** The crew member that owns each stage (SPEC §6). */
export const STAGE_AGENT: Readonly<Record<StageName, string>> = {
  trigger: "Watchman",
  screen: "Sentinel",
  reproduce: "Reproducer",
  investigate: "Detective",
  change: "Fixer",
  verify: "Verifier",
  deliver: "Courier",
};
