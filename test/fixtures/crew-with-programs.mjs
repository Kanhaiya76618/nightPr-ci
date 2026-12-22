// A real supervisor whose worker has two programs running: one started through Omega's LocalSandbox (as Tirion is),
// with a child of its own, and one `docker run`. Usage: crew-with-programs.mjs start <root>.
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { setInterval } from "node:timers";
import { fileURLToPath } from "node:url";
import { LocalSandbox } from "@future-agi/omega-core";
import { Paths } from "../../src/paths.js";
import { ConfigSchema } from "../../src/schemas/config.js";
import { exitWithSupervisor } from "../../src/supervisor/lifeline.js";
import { runSupervisor } from "../../src/supervisor/supervisor.js";
import { dockerRunner } from "../../src/witness/witness.js";

const [mode, root, role] = process.argv.slice(2);
const self = fileURLToPath(import.meta.url);
const paths = new Paths(root);

if (mode === "start") {
  const config = ConfigSchema.parse({ workspaces: [{ id: "team-a" }] });
  await runSupervisor({ paths, config, workers: 1, childArgs: (r) => [self, "child", root, r] });
} else {
  exitWithSupervisor(paths, role);
  setInterval(() => undefined, 1_000);
  if (role === "worker" && !existsSync(path.join(root, "programs.json"))) {
    const program = `
      const inner = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true });
      require("node:fs").writeFileSync(${JSON.stringify(path.join(root, "programs.json"))}, JSON.stringify([process.pid, inner.pid]));
      setInterval(() => {}, 1000);`;
    void new LocalSandbox({ mode: "local", root, inheritEnv: false }).run({ command: process.execPath, args: ["-e", program], timeoutMs: 60_000 });
    void dockerRunner(process.env.NC_DOCKER_PATH)(["run", "--rm", "app-image"]);
    writeFileSync(path.join(root, "worker-ready"), "1");
  }
}
