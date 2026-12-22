import { dockerBinary } from "../config/docker.js";
import { hostLog } from "../log/night-log.js";
import type { Paths } from "../paths.js";
import { killDescendants, removeOwnContainers } from "./programs.js";

/**
 * A child's tie to its supervisor. The supervisor starts each child with an IPC channel nobody sends on: the kernel
 * closes it when the supervisor dies, however it dies (SIGKILL included), and Node emits `disconnect` at once. The
 * child then exits as in a crash: no step is finished and no checkpoint, journal entry or lease is settled. The next
 * start resumes from those, with the lease fencing and check-before-act it uses after any crash.
 */
export const SUPERVISED_ENV = "NC_SUPERVISED";

/** The environment of a supervised child. */
export function supervisedEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, [SUPERVISED_ENV]: "1" };
}

/** Exit when the supervisor is gone. Does nothing in a process no supervisor started (a test, a command run by hand). */
export function exitWithSupervisor(paths: Paths, name: string): void {
  if (process.env[SUPERVISED_ENV] === undefined) {
    return;
  }
  delete process.env[SUPERVISED_ENV]; // Programs this child starts are not supervised children.
  const gone = (): never => crashOut(paths, name);
  if (!process.connected) {
    gone(); // It died while this process was still loading.
  }
  process.once("disconnect", gone);
  // The listener must not keep a child alive that has finished its work (a normal stop).
  process.channel?.unref();
}

/** Everything here is synchronous, so no other work of this process runs in between. */
function crashOut(paths: Paths, name: string): never {
  try {
    const killed = killDescendants(process.pid);
    const docker = dockerBinary();
    if ("path" in docker) {
      removeOwnContainers(docker.path);
    }
    hostLog(paths).write({
      agent: "supervisor", event: "child.supervisor_gone",
      detail: `${name} pid ${process.pid}: the supervisor is gone, so it exits as in a crash; ${killed} program(s) stopped`,
    });
  } finally {
    process.exit(1);
  }
}
