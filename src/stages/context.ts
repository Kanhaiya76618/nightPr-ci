import type { OmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import type { NightLog } from "../log/night-log.js";
import type { ReplayFixture } from "../replay/fixture.js";
import type { CasePayload, StageName } from "../schemas/case.js";
import type { GithubPort } from "../tools/github-port.js";

/** Everything a stage needs for one case. Rebuilt on every run, so nothing here survives a crash. */
export interface CaseContext {
  readonly payload: CasePayload;
  readonly journal: OmegaDurableTaskJournalStore;
  readonly github: GithubPort;
  readonly log: NightLog;
  readonly fixture: ReplayFixture;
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
