import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { nightOf } from "../log/night-log.js";
import { packageRoot } from "../paths.js";
import {
  ChangeSetSchema,
  DiagnosisSchema,
  ReplayCaseSchema,
  TirionResultSchema,
  type CasePayload,
  type ChangeSet,
  type Diagnosis,
  type ReplayCase,
  type TirionResult,
} from "../schemas/case.js";
import { IdSchema } from "../schemas/config.js";
import { RecordedScreenSchema, type RecordedScreen } from "../sentinel/recorded.js";
import { caseId, signatureFor } from "../store/fingerprint.js";

/**
 * A recorded case for keyless runs: `replays/<ws>/<repo>/` holds the case (`case.json`), the Screen input with
 * recorded GitHub, gitleaks and OSV answers (`screen.json`), the Detective's recorded model answer
 * (`detective.json`), Tirion's recorded `result-json` (`tirion-result.json`) and the ChangeSet read from the
 * worktree (`changeset.json`). No API key and no Docker are needed to replay it.
 */
export interface ReplayFixture {
  readonly dir: string;
  readonly case: ReplayCase;
  readonly screen: RecordedScreen;
  readonly detective: Diagnosis;
  readonly tirion: TirionResult;
  readonly changeSet: ChangeSet;
}

export function fixtureDir(workspaceId: string, repo: string): string {
  return path.join(packageRoot(), "replays", IdSchema.parse(workspaceId), IdSchema.parse(repo));
}

export function hasFixture(workspaceId: string, repo: string): boolean {
  return existsSync(path.join(fixtureDir(workspaceId, repo), "case.json"));
}

export function loadFixture(dir: string): ReplayFixture {
  return {
    dir,
    case: ReplayCaseSchema.parse(readJson(dir, "case.json")),
    screen: RecordedScreenSchema.parse(readJson(dir, "screen.json")),
    detective: DiagnosisSchema.parse(readJson(dir, "detective.json")),
    tirion: TirionResultSchema.parse(readJson(dir, "tirion-result.json")),
    changeSet: ChangeSetSchema.parse(readJson(dir, "changeset.json")),
  };
}

/** The queue payload for a recorded case: its id is the fingerprint of the recorded signature. */
export function caseFromFixture(workspaceId: string, repo: string, fixture: ReplayFixture, now: Date): CasePayload {
  const signature = signatureFor(fixture.case.kind, fixture.case.signature);
  return {
    caseId: caseId(workspaceId, repo, fixture.case.kind, signature),
    workspaceId,
    repo,
    kind: fixture.case.kind,
    title: fixture.case.title,
    night: nightOf(now),
    replayDir: fixture.dir,
  };
}

function readJson(dir: string, name: string): unknown {
  const file = path.join(dir, name);
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`cannot read replay file ${file}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}
