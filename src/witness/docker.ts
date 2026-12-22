/**
 * The Witness containers (docs/architecture.md §19.1, SPEC §8): an internal Docker network with no route out,
 * the app, a Playwright server (`run-server`) in Playwright's own image, and the journey runner in the same
 * image. Nothing is published to the host, nothing inherits our environment, and every container drops all
 * capabilities. The Playwright server has no authentication, which is why it never leaves the network.
 */
/** The app container's name on the witness network. Not "app": .app is an HSTS-preloaded TLD, so Chromium forces https. */
export const APP_HOST = "target-app";

export const PLAYWRIGHT_IMAGE = "mcr.microsoft.com/playwright:v1.65.1-noble";
export const PLAYWRIGHT_SERVER_PORT = 3000;

export interface WitnessPlanInput {
  readonly workspaceId: string;
  readonly caseId: string;
  readonly label: "before" | "after";
  readonly journey: string;
  readonly appImage: string;
  readonly appCommand: readonly string[];
  /** Host folder with the built app (mounted read-only at /app). */
  readonly appDir: string;
  readonly appPort: number;
  /** Our built code (`dist/`), mounted read-only at /nc. */
  readonly runnerDir: string;
  /** `node_modules/playwright-core` 1.65.1, mounted read-only (no download on an internal network). */
  readonly playwrightDir: string;
  readonly journeysDir: string;
  readonly evidenceDir: string;
}

export interface WitnessPlan {
  readonly network: string;
  readonly appName: string;
  readonly browserName: string;
  readonly createNetwork: string[];
  readonly app: string[];
  readonly browser: string[];
  readonly runner: string[];
  readonly cleanup: string[][];
}

const HARDENING = ["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "512", "--memory", "2g", "--cpus", "2"];

export function witnessPlan(input: WitnessPlanInput): WitnessPlan {
  const tag = `${input.workspaceId}-${input.caseId}-${input.label}`;
  const network = `nc-${tag}`;
  const appName = `nc-app-${tag}`;
  const browserName = `nc-browser-${tag}`;
  const onNet = ["--network", network];
  return {
    network, appName, browserName,
    createNetwork: ["network", "create", "--internal", network],
    app: ["run", "-d", "--name", appName, ...onNet, "--network-alias", APP_HOST, ...HARDENING,
      "--read-only", "--tmpfs", "/tmp", "-v", `${input.appDir}:/app:ro`, input.appImage, ...input.appCommand],
    browser: ["run", "-d", "--name", browserName, ...onNet, "--network-alias", "browser", "--init", "--ipc=host", ...HARDENING,
      "--user", "pwuser", "-v", `${input.playwrightDir}:/pw:ro`, PLAYWRIGHT_IMAGE,
      "node", "/pw/cli.js", "run-server", "--port", String(PLAYWRIGHT_SERVER_PORT), "--host", "0.0.0.0"],
    runner: ["run", "--rm", ...onNet, "--init", ...HARDENING,
      "-v", `${input.runnerDir}:/nc:ro`, "-v", `${input.playwrightDir}:/node_modules/playwright-core:ro`,
      "-v", `${input.journeysDir}:/journeys:ro`, "-v", `${input.evidenceDir}:/evidence`, PLAYWRIGHT_IMAGE,
      "node", "/nc/witness/runner.js", "--browser", `ws://browser:${PLAYWRIGHT_SERVER_PORT}/`, "--base-url", `http://${APP_HOST}:${input.appPort}`,
      "--journey", `/journeys/${input.journey}.ts`, "--name", input.journey, "--label", input.label, "--evidence", "/evidence",
      "--workspace", input.workspaceId, "--case", input.caseId],
    cleanup: [["rm", "-f", appName, browserName], ["network", "rm", network]],
  };
}
