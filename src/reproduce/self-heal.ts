import { z } from "zod";
import { SELF_HEAL_ROUNDS } from "../constants.js";
import { TestRunSchema, type TestRun } from "../schemas/case.js";
import type { ArtifactFetch } from "./maven-deps.js";
import { couldNotRun } from "./reproducer.js";

/**
 * Self-heal after an offline test run that could not run because artifacts were missing from the shared cache:
 * fetch exactly those coordinates (in the prefetch container) and run the tests again. At most SELF_HEAL_ROUNDS
 * rounds, each its own journaled activity (`self-heal-1`, `self-heal-2`) after `test-run-1`. Still missing after
 * the last round: could_not_run, as before. Repository tracking settings are never changed to get a green run.
 */
export { SELF_HEAL_ROUNDS };

export const FIRST_RUN_STEP = "test-run-1";

export function healStepId(round: number): string {
  return `self-heal-${round}`;
}

const HealRoundSchema = z.strictObject({
  round: z.number().int().min(1),
  status: z.enum(["not_needed", "nothing_fetched", "retried"]),
  coordinates: z.array(z.string()).optional(),
  fetched: z.array(z.string()).optional(),
  alreadyPresent: z.array(z.string()).optional(),
  failed: z.array(z.strictObject({ coordinate: z.string(), reason: z.string() })).optional(),
  run: TestRunSchema.optional(),
});
export type HealRound = z.infer<typeof HealRoundSchema>;

export interface SelfHealPorts {
  readonly fetchArtifacts: (coordinates: readonly string[]) => Promise<ArtifactFetch>;
  /** The test run again, in the no-network sandbox. */
  readonly runTests: () => Promise<TestRun>;
}

/**
 * The first run as it stands after `rounds` self-heal rounds: the last retried run, else `test-run-1`. Reads the
 * stage's journaled step results (a round that did not run, or did not retry, leaves the run as it was).
 */
export function healedRun(results: Readonly<Record<string, unknown>>, rounds: number): TestRun {
  let run = TestRunSchema.parse(results[FIRST_RUN_STEP]);
  for (let r = 1; r <= rounds; r++) {
    const value = results[healStepId(r)];
    const retried = value === undefined ? undefined : HealRoundSchema.parse(value).run;
    run = retried ?? run;
  }
  return run;
}

/**
 * One round: nothing to do unless the run could not run and named missing artifacts. Fetch exactly those; run the
 * tests again only when something new was fetched (a fetch that changed nothing would fail the same way).
 */
export async function selfHealRound(round: number, previous: TestRun, ports: SelfHealPorts): Promise<HealRound> {
  const coordinates = previous.missingArtifacts ?? [];
  if (!couldNotRun(previous) || coordinates.length === 0) {
    return { round, status: "not_needed" };
  }
  const fetch = await ports.fetchArtifacts(coordinates);
  const outcome = {
    round, coordinates: [...coordinates], fetched: [...fetch.fetched], alreadyPresent: [...fetch.alreadyPresent],
    failed: fetch.failed.map((f) => ({ coordinate: f.coordinate, reason: f.reason })),
  };
  if (fetch.fetched.length === 0) {
    return { ...outcome, status: "nothing_fetched" };
  }
  return { ...outcome, status: "retried", run: await ports.runTests() };
}
