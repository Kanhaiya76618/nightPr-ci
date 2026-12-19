import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runOmegaDurableTaskEpoch, type JsonObject, type OmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import type { Paths } from "../paths.js";

/**
 * Write the morning report to `reports/<ws>/<night>.md` as a journaled activity keyed by (ws, night, "report"),
 * with check-before-act: identical content already on disk is a skip, so a crash never delivers it twice.
 */
export async function deliverReport(input: {
  readonly paths: Paths;
  readonly journal: OmegaDurableTaskJournalStore;
  readonly workspaceId: string;
  readonly night: string;
  readonly markdown: string;
}): Promise<{ readonly file: string; readonly skipped: boolean }> {
  const file = input.paths.report(input.workspaceId, input.night);
  const receipt = await runOmegaDurableTaskEpoch({
    taskId: `${input.workspaceId}/report`,
    epochId: input.night,
    journal: input.journal,
    tenancy: { workspaceId: input.workspaceId },
    steps: [
      {
        stepId: "report-markdown",
        stepKind: "activity",
        handler: (): { result: JsonObject } => {
          if (existsSync(file) && readFileSync(file, "utf8") === input.markdown) {
            return { result: { file, idempotentSkip: true } };
          }
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(`${file}.tmp`, input.markdown);
          renameSync(`${file}.tmp`, file);
          return { result: { file } };
        },
      },
    ],
  });
  const step = receipt.steps[0];
  if (receipt.status !== "succeeded" || step === undefined) {
    throw new Error(`report delivery failed: ${step?.error ?? receipt.summary}`);
  }
  const result = step.result as { idempotentSkip?: boolean } | undefined;
  return { file, skipped: step.replayed || result?.idempotentSkip === true };
}
