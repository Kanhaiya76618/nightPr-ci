import { DEPENDENCY_COOLDOWN_HOURS } from "../constants.js";
import { recordedPorts } from "../sentinel/recorded.js";
import type { CasePorts } from "../stages/context.js";
import type { ReplayFixture } from "./fixture.js";

/**
 * Ports for a recorded case: Screen answers from `screen.json`, test runs, bisect probes and Tirion's result
 * from the recording. Nothing touches Docker, Tirion, git or the network.
 */
export function replayPorts(fixture: ReplayFixture, now: Date = new Date()): CasePorts {
  const recorded = fixture.case;
  const runs = recorded.reproduce.runs;
  const bisect = recorded.bisect;
  return {
    screenInput: fixture.screen.input,
    sentinelContext: {
      maintainers: fixture.screen.context?.maintainers ?? [],
      knownAuthors: fixture.screen.context?.knownAuthors ?? [],
      requireSignedCommits: false,
      dependencyCooldownHours: DEPENDENCY_COOLDOWN_HOURS,
      now,
    },
    sentinel: recordedPorts(fixture.screen.recorded),
    runTests: async (n) => {
      const run = runs[(n - 1) % runs.length];
      if (run === undefined) {
        throw new Error("the recording has no test runs");
      }
      return run;
    },
    failingOutput: recorded.reproduce.excerpt,
    ...(bisect === undefined ? {} : { bisect: { commits: bisect.commits, maxProbes: bisect.maxProbes } }),
    probe: async (sha) => {
      const result = bisect?.results[sha];
      if (result === undefined) {
        throw new Error(`the recording has no bisect probe for ${sha}`);
      }
      return result;
    },
    runFixer: async () => fixture.tirion,
    readChangeSet: async () => fixture.changeSet,
    runVerifyTests: async (n) => {
      const verifyRuns = recorded.verify.runs;
      const run = verifyRuns[(n - 1) % verifyRuns.length];
      if (run === undefined) {
        throw new Error("the recording has no verify runs");
      }
      return run;
    },
    sonarCheck: async () => ({ ...(recorded.verify.sonar ?? { status: "skipped", reason: "no SonarQube MCP Server in replay mode" }), newIssues: [] }),
    cloudGate: async () => ({ ...(recorded.verify.cloudGate ?? { status: "timed_out", reason: "no SonarQube Cloud in replay mode" }), failedConditions: [] }),
  };
}
