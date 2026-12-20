import { existsSync } from "node:fs";
import { sleep } from "../cli/output.js";
import { PLUG_TEST_PHASE_TIMEOUT_MS, PLUG_TEST_SANDBOX_IMAGE } from "../constants.js";
import { Paths } from "../paths.js";
import { sandboxContainersFor, sourceRootLeasePath } from "../reproduce/sandbox-recovery.js";
import type { DockerRun } from "../witness/witness.js";
import { readLog, type PlugTestOptions } from "./plug-test.js";

export type PlugTestBase = Pick<PlugTestOptions, "entry" | "configFile" | "root" | "workspaceId" | "repo">;

/**
 * plug-test's Reproduce scenario with the real Omega DockerSandbox: kill the crew while test-run-1's container
 * runs and Omega's source-root lease is held, restart, and require that the takeover cleared that dead
 * worker's lease and container, the case finished, and nothing is left behind or done twice.
 */
export function dockerPlugOptions(base: PlugTestBase, docker: DockerRun, image: string = PLUG_TEST_SANDBOX_IMAGE): PlugTestOptions {
  const paths = new Paths(base.root);
  const worktree = (caseId: string): string => paths.work(base.workspaceId, caseId);
  return {
    ...base,
    killAt: { stage: "reproduce", step: "test-run-1", event: "sandbox.run" },
    env: { NC_PLUG_SANDBOX_IMAGE: image },
    beforeKill: async (caseId) => {
      const deadline = Date.now() + PLUG_TEST_PHASE_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (existsSync(sourceRootLeasePath(worktree(caseId))) && (await sandboxContainersFor(docker, worktree(caseId))).length > 0) {
          return;
        }
        await sleep(100);
      }
      throw new Error("timed out waiting for the DockerSandbox lease and container of test-run-1");
    },
    afterCount: async (caseId) => {
      const problems: string[] = [];
      if (existsSync(sourceRootLeasePath(worktree(caseId)))) {
        problems.push("a DockerSandbox lease is still held on the case worktree");
      }
      const left = await sandboxContainersFor(docker, worktree(caseId));
      problems.push(...left.map((id) => `sandbox container ${id} left behind`));
      const recovered = readLog(paths, base.workspaceId).some((l) => l.caseId === caseId && l.event === "sandbox.recovered" && l.detail.startsWith("cleared"));
      if (!recovered) {
        problems.push("the takeover did not clear the dead worker's sandbox lease");
      }
      return problems;
    },
  };
}
