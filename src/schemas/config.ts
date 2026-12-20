import { z } from "zod";
import { DEFAULT_API_PORT, DEFAULT_MAX_CONCURRENT_CASES, MAX_WORKERS } from "../constants.js";

/** Workspace and repo ids become path segments, so they are restricted to a safe alphabet. */
export const IdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "use lowercase letters, digits and dashes (max 63 chars)");

/** Secrets are referenced by environment variable name only; values never live in config. */
const EnvNameSchema = z.string().regex(/^[A-Z][A-Z0-9_]*$/, "must be an environment variable name");

const MemberSchema = z.strictObject({
  github: z.string().min(1),
  role: z.enum(["owner", "operator", "viewer"]),
});

const BudgetsSchema = z.strictObject({
  perCase: z.strictObject({ steps: z.number().int().positive(), usd: z.number().positive() }),
  perNight: z.strictObject({ usd: z.number().positive() }),
});

const ScheduleSchema = z.strictObject({
  cadence: z.enum(["daily", "manual"]),
  at: z.string().regex(/^\d{2}:\d{2}$/),
  tz: z.string().min(1),
});

const DeliverSchema = z.strictObject({
  autoMergeTo: z.literal("night-integration").optional(),
  report: z.array(z.enum(["discord", "slack", "markdown", "ui"])).default(["markdown"]),
  discordWebhook: EnvNameSchema.optional(),
});

/** A repo's `witness:` block: how to run the built app for Chromium journeys (docs/architecture.md §19.1). */
export const WitnessConfigSchema = z.strictObject({
  appImage: z.string().min(1),
  appCommand: z.array(z.string().min(1)).min(1),
  /** Folder of the built app in the worktree (mounted read-only at /app). */
  appDir: z.string().min(1),
  appPort: z.number().int().positive().default(8080),
  /** Command that builds the app in the no-network sandbox before the journeys (e.g. `./mvnw -q -o -DskipTests package`). */
  build: z.string().min(1).optional(),
});
export type WitnessConfig = z.infer<typeof WitnessConfigSchema>;

const RepoSchema = z.strictObject({
  name: IdSchema,
  github: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "use owner/repo"),
  sandbox: z
    .strictObject({
      image: z.string().min(1),
      network: z.boolean(),
      cpus: z.number().positive(),
      memory: z.string().min(1),
    })
    .optional(),
  commands: z.strictObject({ build: z.string().min(1), test: z.string().min(1) }).optional(),
  tests: z
    .strictObject({
      paths: z.array(z.string()),
      retries: z.number().int().min(1).max(5),
      modifyExisting: z.literal(false),
      addNew: z.boolean(),
    })
    .optional(),
  upgrades: z
    .strictObject({ order: z.array(z.enum(["patch", "minor"])), major: z.literal("report-only") })
    .optional(),
  bisect: z.strictObject({ maxProbes: z.number().int().positive(), maxMinutes: z.number().positive() }).optional(),
  sonar: z
    .strictObject({ organization: z.string(), projectKey: z.string(), gate: z.enum(["required", "advisory"]) })
    .optional(),
  eval: z.strictObject({ minScore: z.number().min(0).max(1) }).optional(),
  guard: z
    .strictObject({ maxDiffLines: z.number().int().positive(), forbiddenPaths: z.array(z.string()) })
    .optional(),
  learn: z.strictObject({ mergedPrs: z.number().int().positive(), lessonTtlDays: z.number().int().positive() }).optional(),
  hunt: z.record(z.string(), z.unknown()).optional(),
  sentinel: z.record(z.string(), z.unknown()).optional(),
  witness: WitnessConfigSchema.optional(),
});

export const WorkspaceSchema = z.strictObject({
  id: IdSchema,
  weight: z.number().positive().default(1),
  maxConcurrentCases: z.number().int().min(1).default(DEFAULT_MAX_CONCURRENT_CASES),
  members: z.array(MemberSchema).default([]),
  secrets: z.record(z.string(), EnvNameSchema).default({}),
  budgets: BudgetsSchema.optional(),
  schedule: ScheduleSchema.optional(),
  /** Live mode: the Detective's model as an Omega `vendor:model` string; its key is `secrets.modelKey`. */
  models: z.strictObject({ detective: z.string().min(1) }).optional(),
  deliver: DeliverSchema.optional(),
  repos: z.array(RepoSchema).default([]),
});

export const CrewSchema = z.strictObject({
  workers: z.number().int().min(1).max(MAX_WORKERS).optional(),
  apiPort: z.number().int().min(0).max(65_535).default(DEFAULT_API_PORT),
});

export const ConfigSchema = z
  .strictObject({
    crew: CrewSchema.default({ apiPort: DEFAULT_API_PORT }),
    workspaces: z.array(WorkspaceSchema).min(1),
  })
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    for (const ws of config.workspaces) {
      if (seen.has(ws.id)) {
        ctx.addIssue({ code: "custom", message: `duplicate workspace id ${ws.id}`, path: ["workspaces"] });
      }
      seen.add(ws.id);
    }
  });

export type Config = z.infer<typeof ConfigSchema>;
export type WorkspaceConfig = z.infer<typeof WorkspaceSchema>;
