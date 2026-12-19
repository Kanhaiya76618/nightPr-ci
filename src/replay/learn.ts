import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { OmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { z } from "zod";
import type { NightLog } from "../log/night-log.js";
import { runLearnJob, type LearnResult } from "../memory/learn-job.js";
import type { Paths } from "../paths.js";

const RecordedLearnSchema = z.strictObject({
  pulls: z.array(
    z.strictObject({
      number: z.number().int(),
      title: z.string(),
      body: z.string(),
      merged: z.boolean(),
      labels: z.array(z.string()),
      files: z.array(z.strictObject({ path: z.string(), added: z.number(), removed: z.number(), status: z.string() })),
      reviews: z.array(z.string()),
    }),
  ),
  /** The Historian model's recorded answer, served by Omega's scripted model. */
  reply: z.string(),
});

/**
 * The learn job for a recorded repo (`replays/<ws>/<repo>/learn.json`): recorded closed PRs instead of GitHub
 * and Omega's scripted model instead of a provider. Returns undefined when there is no recording.
 */
export async function learnFromRecording(input: {
  readonly dir: string;
  readonly paths: Paths;
  readonly journal: OmegaDurableTaskJournalStore;
  readonly log: NightLog;
  readonly workspaceId: string;
  readonly repo: string;
}): Promise<LearnResult | undefined> {
  const file = path.join(input.dir, "learn.json");
  if (!existsSync(file)) {
    return undefined;
  }
  const recorded = RecordedLearnSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  return runLearnJob({
    ...input,
    pulls: recorded.pulls,
    model: scriptedModel({ id: "nc-replay-historian", turns: [recorded.reply] }),
    now: new Date(),
  });
}
