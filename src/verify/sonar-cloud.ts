import { z } from "zod";
import { SONAR_GATE_BUDGET_MS, SONAR_POLL_MAX_MS, SONAR_POLL_START_MS, SONAR_TIMEOUT_MS } from "../constants.js";

const SONARCLOUD = "https://sonarcloud.io";

const PullRequestsSchema = z.object({
  pullRequests: z.array(z.object({ key: z.string(), analysisDate: z.string().optional(), commit: z.object({ sha: z.string() }).optional() })),
});
const GateSchema = z.object({
  projectStatus: z.object({
    status: z.enum(["OK", "WARN", "ERROR", "NONE"]),
    conditions: z.array(z.object({ status: z.string(), metricKey: z.string(), actualValue: z.string().optional() })).default([]),
  }),
});

export type CloudGateStatus = "passed" | "failed" | "timed_out";

export interface CloudGateResult {
  readonly status: CloudGateStatus;
  readonly reason: string;
  readonly failedConditions: readonly string[];
}

export interface SonarCloudClient {
  get(apiPath: string): Promise<unknown>;
}

/** A read-only SonarQube Cloud client (Bearer token; the token is never logged). */
export function sonarCloudClient(token: string, fetchImpl: typeof fetch = fetch): SonarCloudClient {
  return {
    async get(apiPath) {
      const res = await fetchImpl(`${SONARCLOUD}${apiPath}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(SONAR_TIMEOUT_MS) });
      if (!res.ok) {
        throw new Error(`SonarQube Cloud GET ${apiPath.split("?")[0]} answered HTTP ${res.status}`);
      }
      return res.json() as Promise<unknown>;
    },
  };
}

export interface GateQuery {
  readonly projectKey: string;
  readonly prNumber: number;
  readonly headSha: string;
}

/**
 * Gate 5: wait until `api/project_pull_requests/list` shows this PR analysed at its head SHA (the gate answer
 * carries no SHA), then read `api/qualitygates/project_status?pullRequest=`. Backoff 5 s, 10 s, ... max 60 s,
 * within the Verify budget. A time-out is `timed_out`, never `passed`.
 */
export async function waitForCloudGate(
  client: SonarCloudClient,
  q: GateQuery,
  sleep: (ms: number) => Promise<void>,
  budgetMs = SONAR_GATE_BUDGET_MS,
): Promise<CloudGateResult> {
  const key = encodeURIComponent(q.projectKey);
  let waited = 0;
  let delay = SONAR_POLL_START_MS;
  for (;;) {
    const list = PullRequestsSchema.parse(await client.get(`/api/project_pull_requests/list?project=${key}`));
    const pr = list.pullRequests.find((p) => p.key === String(q.prNumber));
    if (pr?.commit?.sha === q.headSha && pr.analysisDate !== undefined) {
      break;
    }
    if (waited + delay > budgetMs) {
      return { status: "timed_out", reason: `no SonarQube analysis of PR #${q.prNumber} at ${q.headSha.slice(0, 7)} within ${Math.round(budgetMs / 1000)} s`, failedConditions: [] };
    }
    await sleep(delay);
    waited += delay;
    delay = Math.min(SONAR_POLL_MAX_MS, delay * 2);
  }
  const gate = GateSchema.parse(await client.get(`/api/qualitygates/project_status?projectKey=${key}&pullRequest=${q.prNumber}`));
  const failed = gate.projectStatus.conditions.filter((c) => c.status === "ERROR").map((c) => `${c.metricKey}=${c.actualValue ?? "?"}`);
  return gate.projectStatus.status === "OK"
    ? { status: "passed", reason: "SonarQube Cloud PR gate OK", failedConditions: [] }
    : { status: "failed", reason: `SonarQube Cloud PR gate ${gate.projectStatus.status}`, failedConditions: failed };
}
