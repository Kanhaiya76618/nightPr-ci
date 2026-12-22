import type { OmegaAuditLogStore, OmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import type { GuardPolicy } from "../guard/rules.js";
import type { ProbeResult } from "../investigate/bisect.js";
import type { NightLog } from "../log/night-log.js";
import type { Paths } from "../paths.js";
import type { ReplayFixture } from "../replay/fixture.js";
import type { BisectCommit, CasePayload, ChangeSet, Proof, StageName, TestRun, TirionResult } from "../schemas/case.js";
import type { ProofWrite } from "../hunt/proof-file.js";
import type { ScreenInput, SentinelContext, SentinelPorts } from "../sentinel/types.js";
import type { GithubPort } from "../tools/github-port.js";
import type { Lesson } from "../memory/lessons.js";
import type { Finding, Lead } from "../hunt/finding.js";
import type { LeadSearch } from "../hunt/leads.js";
import type { JourneyResult } from "../witness/witness.js";
import type { CaseCandidate } from "../schedule/sources.js";
import type { SonarCheckResult } from "../verify/sonar-check.js";
import type { SonarIssueLookup, SonarIssueRef } from "../verify/sonar-issue.js";
import type { CloudGateResult } from "../verify/sonar-cloud.js";
import type { SandboxRecovery } from "../reproduce/sandbox-recovery.js";
import type { PrefetchResult } from "../reproduce/reproducer.js";
import type { ArtifactFetch } from "../reproduce/maven-deps.js";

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
  /** A recording's failing output, for recorded runs that carry no excerpt of their own (live: ""). */
  readonly failingOutput: string;
  /** Download the build's dependencies once per pom hash (its own container, with network), so test runs are offline. */
  readonly prefetch?: () => Promise<PrefetchResult>;
  /** Self-heal: fetch exactly these missing artifacts into the shared cache (the prefetch container, with network). */
  readonly fetchArtifacts?: (coordinates: readonly string[]) => Promise<ArtifactFetch>;
  /**
   * Before a test-run step is taken over: clear the sandbox lease and containers a dead worker of this host
   * left on the case worktree. Throws when the lease must stay (its owner is alive, or another host's).
   */
  readonly recoverSandbox?: () => Promise<SandboxRecovery>;
  /** Commits since the last green one, if known (Night Bisect). */
  readonly bisect?: { readonly commits: readonly BisectCommit[]; readonly maxProbes: number };
  readonly probe: (sha: string) => Promise<ProbeResult>;
  /** Tirion in the case worktree, then the ChangeSet read from git. */
  readonly runFixer: (task: string) => Promise<TirionResult>;
  readonly readChangeSet: () => Promise<ChangeSet>;
  /** Verify: build + tests on the fix, run `n`. */
  readonly runVerifyTests: (n: number) => Promise<TestRun>;
  /** Gate 4: the SonarQube MCP Server's analysis of the changed files, base vs fix. */
  readonly sonarCheck: (changeSet: ChangeSet, issue?: SonarIssueRef) => Promise<SonarCheckResult>;
  /** `sonar_issue` cases: the issue as SonarQube has it now. Unset without a SonarQube project and token. */
  readonly sonarIssue?: () => Promise<SonarIssueLookup>;
  /** Gate 5: the SonarQube Cloud PR gate at this head SHA. */
  readonly cloudGate: (prNumber: number, headSha: string) => Promise<CloudGateResult>;
  /** Historian lessons for a query (Omega memory, tenant-scoped). */
  readonly recallLessons?: (query: string) => Promise<readonly Lesson[]>;
  /** Hunter (`pr_review` cases): leads, and proving one with a new failing test (proof-first). */
  readonly hunt?: {
    readonly leads: () => Promise<LeadSearch>;
    readonly prove: (lead: Lead) => Promise<Finding>;
  };
  /** `repo_bug` cases: write the hunt's proof test into the case worktree (check-before-act; see hunt/proof-file.ts). */
  readonly writeProof?: (proof: Proof) => Promise<ProofWrite>;
  /** Deliver of a `repo_hunt` case: put candidates on the fair queue (deduped by case id). */
  readonly enqueue?: (candidates: readonly CaseCandidate[]) => { readonly enqueued: number; readonly deduped: number };
  /** Witness (repos with a `witness:` block): Chromium journeys on the base commit and on the fix. */
  readonly witness?: {
    readonly journeys: readonly string[];
    readonly baseSha: string;
    readonly run: (label: "before" | "after", journey: string) => Promise<JourneyResult>;
  };
}

/** Per-run flags set by Screen and read by the guard (rebuilt from the checkpoint on resume). */
export interface CaseFlags {
  untrustedText: boolean;
}

/** Everything a stage needs for one case. Rebuilt on every run, so nothing here survives a crash. */
export interface CaseContext {
  readonly paths: Paths;
  readonly payload: CasePayload;
  readonly journal: OmegaDurableTaskJournalStore;
  readonly github: GithubPort;
  readonly log: NightLog;
  /** Replay mode only: the recording (live cases carry their signature in the payload). */
  readonly fixture?: ReplayFixture;
  readonly ports: CasePorts;
  readonly audit: OmegaAuditLogStore;
  readonly policy: GuardPolicy;
  /** The repo's `sonar.gate`. Unset means required: only an explicit `advisory` lets a skipped Sonar gate through. */
  readonly sonarGate?: "required" | "advisory";
  readonly flags: CaseFlags;
  /** Ask the Detective once more: its invalid answer and the validation error in, a new answer out. */
  readonly askDetective?: (answer: string, error: string) => Promise<string>;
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
