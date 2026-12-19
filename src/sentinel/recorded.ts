import { z } from "zod";
import { coordKey } from "./dependencies.js";
import { ScreenInputSchema, type SentinelPorts } from "./types.js";

/** Recorded outside answers for a Screen input: replay mode and the fixture tests use them, no network. */
export const RecordedAnswersSchema = z.strictObject({
  reachable: z.array(z.string()),
  leaks: z.array(z.strictObject({ file: z.string(), rule: z.string(), line: z.number().int(), commit: z.string() })),
  osv: z.record(z.string(), z.array(z.string())),
  publishedAt: z.record(z.string(), z.string()),
});
export type RecordedAnswers = z.infer<typeof RecordedAnswersSchema>;

export const RecordedScreenSchema = z.object({
  input: ScreenInputSchema,
  recorded: RecordedAnswersSchema,
  /** Known maintainers and authors for the identity check (replay mode). */
  context: z
    .strictObject({
      maintainers: z.array(z.strictObject({ login: z.string(), name: z.string().optional() })),
      knownAuthors: z.array(z.string()),
    })
    .optional(),
});
export type RecordedScreen = z.infer<typeof RecordedScreenSchema>;

export function recordedPorts(recorded: RecordedAnswers): SentinelPorts {
  return {
    reachable: async (_repo, sha) => recorded.reachable.includes(sha),
    scanSecrets: async () => recorded.leaks,
    osv: async (coords) => coords.map((c) => recorded.osv[coordKey(c)] ?? []),
    publishedAt: async (c) => {
      const at = recorded.publishedAt[coordKey(c)];
      return at === undefined ? undefined : new Date(at);
    },
  };
}
