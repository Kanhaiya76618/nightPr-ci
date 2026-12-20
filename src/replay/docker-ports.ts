import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PLUG_TEST_SANDBOX_SLEEP_S, TEST_RUN_TIMEOUT_MS } from "../constants.js";
import type { NightLog } from "../log/night-log.js";
import type { Paths } from "../paths.js";
import { createTestSandbox } from "../reproduce/reproducer.js";
import { recordSandboxOwner, recoverStaleSandbox } from "../reproduce/sandbox-recovery.js";
import type { CasePayload } from "../schemas/case.js";
import type { CasePorts } from "../stages/context.js";
import type { DockerRun } from "../witness/witness.js";

export interface DockerReplayInput {
  readonly base: CasePorts;
  readonly paths: Paths;
  readonly payload: CasePayload;
  readonly log: NightLog;
  /** The image the sandbox runs (`NC_PLUG_SANDBOX_IMAGE`). */
  readonly image: string;
  /** Absolute path of the docker binary. */
  readonly dockerPath: string;
  readonly docker: DockerRun;
}

/**
 * `plug-test --docker`: a recorded case whose Reproduce runs go through the real Omega DockerSandbox (network
 * none, a sleep in a small image) on the case worktree, so a SIGKILL can land while the sandbox holds its
 * source-root lease and a container runs. The test outcome still comes from the recording.
 */
export function dockerReplayPorts(input: DockerReplayInput): CasePorts {
  const { workspaceId, caseId } = input.payload;
  const worktree = input.paths.work(workspaceId, caseId);
  const caseDir = input.paths.caseDir(workspaceId, caseId);
  const runTests = async (n: number) => {
    mkdirSync(worktree, { recursive: true });
    writeFileSync(path.join(worktree, "README.txt"), `plug-test worktree for case ${caseId}\n`);
    recordSandboxOwner(caseDir, worktree);
    input.log.write({ caseId, agent: "Reproducer", stage: "reproduce", step: `test-run-${n}`, event: "sandbox.run", detail: input.image });
    const sandbox = createTestSandbox({ image: input.image, cpus: 1, memory: "256m" }, worktree, input.dockerPath);
    const result = await sandbox.run({ command: "sh", args: ["-c", `sleep ${PLUG_TEST_SANDBOX_SLEEP_S}; echo ok`], timeoutMs: TEST_RUN_TIMEOUT_MS });
    if (result.exitCode !== 0) {
      throw new Error(`the plug-test sandbox run failed (exit ${result.exitCode}): ${result.stderr.slice(-500)}`);
    }
    return input.base.runTests(n);
  };
  return {
    ...input.base,
    runTests,
    recoverSandbox: () => recoverStaleSandbox({ worktree, caseDir, docker: input.docker }),
  };
}
